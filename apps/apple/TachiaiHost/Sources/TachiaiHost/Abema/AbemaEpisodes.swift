import Foundation
import TachiaiCore

/// What a prepared episode plays, until `expiresAtMs`. Its address carries a
/// signed token.
struct AbemaEpisodeSource: Equatable, Sendable, Redacted {
    let address: String
    let expiresAtMs: Int64
    /// Where the pictures shown while scrubbing are.
    let timeline: String?
    /// The account it was prepared with; nil for a guest (#1777).
    var account: AbemaFeedGrant? = nil
}

/// Prepares a free episode for AVPlayer as a guest, or with the instance's
/// saved account (#1777), in a page of its own that ends with it (the replay
/// steps of Android's `AbemaBootstrapDriver`).
/// ABEMA's own code chooses the stream, among those AVPlayer can play: HLS
/// whose playlist names an ordinary key. Any other choice ends the
/// preparation.
struct AbemaEpisodes: Sendable {
    static let plays = [AbemaReplayDelivery.hlsCustomRawKey]

    let helper: AbemaHelper
    let code: any AbemaCodeSource
    let pages: any AbemaPages
    let clock: AccountClock
    var log: @Sendable (String) -> Void = AbemaLog.write

    /// Every request goes on `path`. `account`, when given, is asked for
    /// while the page starts: the feed's saved account, or nil for a guest.
    func source(
        _ episode: String, account acquire: (@Sendable () async throws(FeedRefusal) -> AbemaFeedGrant?)? = nil,
        through path: RoutePath
    ) async throws(FeedRefusal) -> AbemaEpisodeSource {
        let run = AbemaBootstrapRun(episodeId: episode, channelId: nil, slotIdentity: nil, modern: false, continuous: false)
        guard let policy = abemaBootstrapCsp(run: run).flatMap({ abemaInjectedScriptsCsp(policy: $0) }),
            // The page signs its guest in by itself once it starts.
            let guest = abemaRequestUrl(request: .guest),
            abemaBootstrapRequestAllowed(url: guest, mainFrame: false, method: "POST", run: run)
        else { throw FeedRefusal(.preparationFailed) }
        let deadline = clock.monotonicMs() + abemaPreparationLimits().readinessMs
        let account = acquire.map(AbemaPageAccount.init)
        defer { account?.cancel() }
        do {
            let nonce = (0..<16).map { _ in String(format: "%02x", UInt8.random(in: 0...255)) }.joined()
            let page = try await pages.open(
                AbemaPageContents(
                    address: abemaBootstrapPageUrl(), policy: policy,
                    scripts: helper.playbackScripts(try await code.code(through: path)),
                    start: helper.playbackStart(nonce: nonce, episode: episode, plays: Self.plays, deferred: account != nil),
                    name: "__tachiaiNative_\(nonce)"), through: path)
            let preparation = AbemaPreparation(
                page: AbemaPageReader(page: page, clock: clock, deadline: deadline), run: run, episode: episode, account: account,
                log: log)
            let ended: Result<AbemaEpisodeSource, any Error>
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

private struct AbemaPreparation: Sendable {
    private struct Locale: Decodable {
        let language: String
        let timeZone: String
    }

    private struct Selection: Decodable {
        struct Stream: Decodable {
            let technology: String
            let systemId: String
            let rawKey: Bool
            let adMode: String
        }
        struct Pair: Decodable {
            let name: String
            let value: String
        }

        let uri: String
        let advertised: String
        let manifestQuery: [Pair]
        let stream: Stream
    }

    let page: AbemaPageReader
    let run: AbemaBootstrapRun
    let episode: String
    /// The feed's account, which the page waits for.
    let account: AbemaPageAccount?
    let log: @Sendable (String) -> Void

    func source() async throws -> AbemaEpisodeSource {
        let grant = try await account?.deliver(to: page)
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
            ) { .token(url: $0, maximum: $1) }.text)
        guard try await page.call(.mediaToken(token, version: abemaAppVersion())) == "ACCEPTED" else { throw AbemaPageReader.Stopped() }

        // The page keeps the answer for ABEMA's own code.
        let answer = try await text(abemaBootstrapProgramUrl(episodeId: episode), .program, keep: true) {
            .program(url: $0, maximum: $1)
        }
        let program = try abemaBootstrapProgram(
            bodyText: answer.text, episodeId: episode, configured: true, nowMs: page.clock.wallMs())
        let limits = abemaBootstrapLimits()
        let gateway = try admitted(abemaRequestUrl(request: .playbackResources(arin: program.arin)))
        guard
            let chosen = try await page.text(
                .programSource(
                    answer.handle, arin: program.arin, expiresAtMs: program.expiresAtMs, timeline: program.timelinePrefix,
                    gateway: gateway), maximum: Int(limits.replaySourceUnits)),
            let selection = try? JSONDecoder().decode(Selection.self, from: Data(chosen.text.utf8)),
            selection.manifestQuery.count <= Int(limits.manifestQueryPairs)
        else { throw AbemaPageReader.Unusable() }
        let stream = AbemaReplayStream(
            technology: selection.stream.technology, systemId: selection.stream.systemId, rawKey: selection.stream.rawKey,
            adMode: selection.stream.adMode)
        guard let delivery = abemaReplayStreamDelivery(stream: stream, playable: AbemaEpisodes.plays),
            abemaBootstrapDeliveryEpisodeSource(delivery: delivery, url: selection.uri, episodeId: episode, mediaToken: token),
            abemaReplayDeliverySourceBound(
                delivery: delivery, url: selection.uri, advertised: selection.advertised, episodeId: episode, mediaToken: token,
                manifestQuery: selection.manifestQuery.map { AbemaQueryPair(name: $0.name, value: $0.value) })
        else { throw AbemaPageReader.Unusable() }
        return AbemaEpisodeSource(
            address: selection.uri, expiresAtMs: program.expiresAtMs, timeline: program.timelinePrefix, account: grant)
    }

    private func text(
        _ url: String?, _ operation: AbemaRequestOperation, keep: Bool = false, _ step: (String, Int) -> AbemaPageStep
    ) async throws -> (handle: Int, text: String) {
        let maximum = Int(abemaResponseBytes(operation: operation) ?? 0)
        guard let answer = try await page.text(step(try admitted(url), maximum), maximum: maximum, keep: keep) else {
            throw AbemaPageReader.Unusable()
        }
        return answer
    }

    /// WKWebView does not show the app a page's requests, so each is asked
    /// about before the page is told to send it.
    private func admitted(_ url: String?) throws -> String {
        guard let url, abemaBootstrapRequestAllowed(url: url, mainFrame: false, method: "GET", run: run) else {
            throw AbemaPageReader.Unusable()
        }
        return url
    }

    /// Why the preparation ended: the account's failure, or what the core
    /// reads in the page's report.
    func refusal(_ error: any Error) async -> FeedRefusal {
        if let refused = error as? FeedRefusal { return refused }
        return await page.refusal(error, kind: "REPLAY", log: log)
    }
}

extension AbemaPageReader {
    private struct Metadata: Decodable {
        let phase: String
        let modules: Int64?
        let lastModule: Int64?
        let http: Int32
        let failure: String
        /// A slot's start, in epoch seconds, when it has not begun (#1747).
        let startAt: Int64?
    }

    /// Why a preparation of this `kind` (`REPLAY`, `LIVE`, `SLOT`) ended, as the core
    /// reads the page's report; `fallback` when the report gives no reason.
    /// The page is first told what the core refused, as on Android.
    func refusal(
        _ error: any Error, kind: String, fallback: FeedFailureReason = .preparationFailed, log: @Sendable (String) -> Void
    ) async -> FeedRefusal {
        if let read = error as? AbemaBootstrapReadError {
            let refused = abemaBootstrapPhaseRefusal(error: read, diagnostic: false)
            _ = try? await call(.refuse(phase: refused.phase, failure: refused.failure))
        }
        let metadata: Metadata? = try? await answer(.metadata)
        var input =
            metadata.map {
                abemaHelperFailureInput(
                    phase: $0.phase, httpStatus: $0.http, failure: $0.failure, startAtEpochSeconds: $0.startAt)
            }
            ?? AbemaBootstrapFailureInput(timedOut: false, cancelled: false, request: nil, refusal: nil, scheduledStartEpochMs: nil)
        if error is Late { input.timedOut = true }
        var refusal = abemaBootstrapFeedFailure(input: input).map { FeedRefusal($0) } ?? FeedRefusal(fallback)
        guard !Task.isCancelled else { return refusal }
        if let metadata { log(Self.line(metadata, kind: kind)) }
        // A phase alone is for the device's log, as on Android.
        let failure = metadata?.failure ?? "NONE"
        if failure != "NONE" || input.timedOut {
            refusal.category = failureJournalAbemaHelperCategory(failure: failure == "NONE" ? "TIMER_EXPIRED" : failure)
        }
        return refusal
    }

    /// Where the preparation stood, with its last request's HTTP status.
    private static func line(_ metadata: Metadata, kind: String) -> String {
        func number(_ key: DiagnosticKey, _ value: Int64?) -> [DiagnosticField] {
            value.map { [DiagnosticField(key: key, value: .number(value: $0))] } ?? []
        }
        return diagnosticLine(
            tag: .abemaPlayback,
            fields: [
                DiagnosticField(key: .kind, value: .name(value: kind)),
                DiagnosticField(key: .phase, value: .name(value: metadata.phase)),
            ] + number(.modules, metadata.modules) + number(.lastModule, metadata.lastModule)
                + number(.http, Int64(metadata.http)) + [DiagnosticField(key: .failure, value: .name(value: metadata.failure))])
    }
}
