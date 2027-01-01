import Foundation
import TachiaiCore

/// Reads ABEMA's lists as a guest. Each read has a page and a guest of its
/// own, which end with it, and its provider's route for every request, as on
/// Android.
struct AbemaGuests: Sendable {
    let instance: String
    let routes: ProviderRoutes
    let helper: AbemaHelper
    let code: any AbemaCodeSource
    let pages: any AbemaPages
    let clock: AccountClock
    var log: @Sendable (String) -> Void = AbemaLog.write

    /// Signs a guest in, does `work` and ends the page, all within the core's
    /// time for one read.
    func read<Value: Sendable>(
        _ scope: AbemaMetadataScope, _ work: @escaping @Sendable (AbemaRun) async throws -> Value
    ) async throws(CatalogRefusal) -> Value {
        guard let policy = abemaMetadataCsp(scope: scope).flatMap({ abemaInjectedScriptsCsp(policy: $0) }),
            let admission = abemaMetadataAdmissionStart(scope: scope),
            let operation = scope.operation.names
        else { throw CatalogRefusal(failure: .invalidInput) }
        let deadline = clock.monotonicMs() + Int64(abemaRequestLimits().metadataRunMs)
        do {
            return try await routes.through(instance, for: abemaMetadataRoutePurpose(operation: scope.operation)) { path in
                let nonce = (0..<16).map { _ in String(format: "%02x", UInt8.random(in: 0...255)) }.joined()
                let page: any AbemaPage
                do {
                    page = try await pages.open(
                        AbemaPageContents(
                            address: abemaMetadataRuntime().pageUrl, policy: policy,
                            scripts: helper.scripts(try await code.code(through: path)),
                            start: helper.start(nonce: nonce, operation: operation.page),
                            name: "__tachiaiGuest_\(nonce)"), through: path)
                } catch {
                    if !Task.isCancelled { routes.failures.report(.catalogLoad, .abemaPage(error)) }
                    throw error
                }
                let run = AbemaRun(
                    page: page, scope: scope, read: operation.read, admission: admission, clock: clock, deadline: deadline)
                let ended: Result<Value, any Error>
                do {
                    ended = .success(
                        try await withTaskCancellationHandler {
                            try await run.signIn()
                            let value = try await work(run)
                            try await run.complete()
                            return value
                        } onCancel: {
                            Task { await page.close() }
                        })
                } catch {
                    ended = .failure(error)
                    if !Task.isCancelled { report(await run.result(of: error), scope.operation) }
                }
                await page.close()
                return try ended.get()
            }
        } catch {
            throw error as? CatalogRefusal ?? CatalogRefusal(failure: .temporary)
        }
    }

    /// How the read ended, which names the request and its HTTP status.
    private func report(_ result: String, _ operation: AbemaMetadataOperation) {
        routes.failures.report(.catalogLoad, failureJournalAbemaMetadataCategory(result: result))
        let tag: DiagnosticTag =
            switch operation {
            case .fetchSeries: .abemaSeriesRuntime
            case .fetchSchedule: .abemaScheduleRuntime
            case .fetchSearch: .abemaSearchRuntime
            case .fetchReplayLengths: .abemaReplayRuntime
            case .fetchEpisode: .abemaEpisodeRuntime
            default: .abemaGuestRuntime
            }
        log(diagnosticEventLine(tag: tag, event: result, fields: []))
    }
}

extension AbemaGuests {
    /// A TV sign-in's device link (#1989; Android's isolated runtime's
    /// `PREPARE_ACCOUNT_LINK`): a fresh guest on ABEMA's page, which ends
    /// with it, asks for ABEMA's device challenge, and ABEMA's own models
    /// build its request bodies, each checked by the core. Nil when the page
    /// or the route failed; only the page's closed result is logged.
    func deviceLink() async -> AbemaPreparedDeviceLink? {
        let scope = AbemaMetadataScope(
            operation: .prepareAccountLink, episodeId: nil, series: nil, slot: nil, search: nil, replay: nil, accountBound: false)
        guard let policy = abemaMetadataCsp(scope: scope).flatMap({ abemaInjectedScriptsCsp(policy: $0) }),
            let admission = abemaMetadataAdmissionStart(scope: scope)
        else { return nil }
        let deadline = clock.monotonicMs() + Int64(abemaRequestLimits().metadataRunMs)
        return try? await routes.through(instance, for: abemaMetadataRoutePurpose(operation: .prepareAccountLink)) { path in
            let nonce = (0..<16).map { _ in String(format: "%02x", UInt8.random(in: 0...255)) }.joined()
            let page = try await pages.open(
                AbemaPageContents(
                    address: abemaMetadataRuntime().pageUrl, policy: policy,
                    scripts: helper.scripts(try await code.code(through: path)),
                    start: helper.start(nonce: nonce, operation: "PREPARE_ACCOUNT_LINK"), name: "__tachiaiGuest_\(nonce)"),
                through: path)
            let run = AbemaRun(page: page, scope: scope, read: nil, admission: admission, clock: clock, deadline: deadline)
            var link: AbemaPreparedDeviceLink?
            do {
                link = try await withTaskCancellationHandler {
                    try await run.signIn()
                    return try await run.deviceLink()
                } onCancel: {
                    Task { await page.close() }
                }
            } catch {
                if !Task.isCancelled {
                    log(diagnosticEventLine(tag: .abemaGuestRuntime, event: await run.result(of: error), fields: []))
                }
            }
            await page.close()
            return link
        }
    }

    /// The guest a TV's ID and one-time password sign-in sends with (#2040;
    /// Android's isolated runtime's `PREPARE_ACCOUNT_VALIDATION`): a fresh
    /// guest on ABEMA's page, which ends with it, whose own profile names
    /// it. Nil when the page or the route failed; only the page's closed
    /// result is logged.
    func signInGuest() async -> AbemaSignInGuest? {
        let scope = AbemaMetadataScope(
            operation: .prepareAccountValidation, episodeId: nil, series: nil, slot: nil, search: nil, replay: nil,
            accountBound: false)
        guard let policy = abemaMetadataCsp(scope: scope).flatMap({ abemaInjectedScriptsCsp(policy: $0) }),
            let admission = abemaMetadataAdmissionStart(scope: scope)
        else { return nil }
        let deadline = clock.monotonicMs() + Int64(abemaRequestLimits().metadataRunMs)
        return try? await routes.through(instance, for: abemaMetadataRoutePurpose(operation: .prepareAccountValidation)) { path in
            let nonce = (0..<16).map { _ in String(format: "%02x", UInt8.random(in: 0...255)) }.joined()
            let page = try await pages.open(
                AbemaPageContents(
                    address: abemaMetadataRuntime().pageUrl, policy: policy,
                    scripts: helper.scripts(try await code.code(through: path)),
                    start: helper.start(nonce: nonce, operation: "PREPARE_ACCOUNT_VALIDATION"),
                    name: "__tachiaiGuest_\(nonce)"),
                through: path)
            let run = AbemaRun(page: page, scope: scope, read: nil, admission: admission, clock: clock, deadline: deadline)
            var guest: AbemaSignInGuest?
            do {
                guest = try await withTaskCancellationHandler {
                    try await run.signIn()
                    return try await run.signInGuest(deadlineMs: deadline)
                } onCancel: {
                    Task { await page.close() }
                }
            } catch {
                if !Task.isCancelled {
                    log(diagnosticEventLine(tag: .abemaGuestRuntime, event: await run.result(of: error), fields: []))
                }
            }
            await page.close()
            return guest
        }
    }
}

extension AbemaMetadataOperation {
    /// Its name on the page, and what the core calls its refusals.
    fileprivate var names: (page: String, read: AbemaMetadataRead)? {
        switch self {
        case .fetchEpisode: ("FETCH_EPISODE", .episode)
        case .fetchSeries: ("FETCH_SERIES", .series)
        case .fetchSlot: ("FETCH_SLOT", .slot)
        case .fetchSchedule: ("FETCH_SCHEDULE", .schedule)
        case .fetchSearch: ("FETCH_SEARCH", .search)
        case .fetchReplayLengths: ("FETCH_REPLAY_LENGTHS", .replayLengths)
        default: nil
        }
    }
}

/// One guest's read. The core builds each request and reads each answer; the
/// page sends it (Android's `AbemaMetadataRuntimeCoordinator`).
actor AbemaRun {
    private struct Status: Decodable {
        let state: String
        let failure: String
    }

    private struct Client: Decodable {
        let language: String
        let timeZone: String
    }

    private struct Selected: Decodable { let uri: String? }

    private typealias Unusable = AbemaPageReader.Unusable

    private let page: AbemaPageReader
    private let scope: AbemaMetadataScope
    /// The list it reads; nil for a TV sign-in's device link.
    private let read: AbemaMetadataRead?
    private var admission: AbemaMetadataAdmissionState
    private let clock: AccountClock
    /// How the page ended the read, as the core names it.
    private var refused: String?
    /// The broadcast whose replay length is read next.
    private var nextSlot = 0
    /// The guest the page signed in, once it has.
    private var guest: (user: String, token: String)?

    init(
        page: any AbemaPage, scope: AbemaMetadataScope, read: AbemaMetadataRead?, admission: AbemaMetadataAdmissionState,
        clock: AccountClock, deadline: Int64
    ) {
        self.page = AbemaPageReader(page: page, clock: clock, deadline: deadline)
        self.scope = scope
        self.read = read
        self.admission = admission
        self.clock = clock
    }

    // MARK: The guest

    func signIn() async throws {
        while true {
            // Nil until the page's script has run.
            let status: Status? = try await page.answer(.status)
            switch status?.state {
            case nil, "WAITING", "MODULES": try await page.wait(100)
            case "READY":
                try admit(abemaRequestUrl(request: .guest), method: "POST")
                guard let body = try await text(.guest, maximum: Int(abemaResponseBytes(operation: .guest) ?? 0)) else { throw Unusable() }
                let user = try revealAbemaGuestValue(body: body, field: .userId)
                let token = try revealAbemaGuestValue(body: body, field: .accessToken)
                guard try await page.call(.bind(user: user, token: token)) == "true" else { throw await refusal() }
                guest = (user, token)
                return
            default: throw await refusal()
            }
        }
    }

    /// The page's last check.
    func complete() async throws {
        guard try await page.call(.complete) == "true" else { throw await refusal() }
    }

    // MARK: Requests

    /// One of the scope's requests, with its answer as `parse` reads it.
    func get<Value: Sendable>(_ request: AbemaRequest, _ parse: @Sendable (String) throws -> Value) async throws -> Value {
        guard let body = try await fetch(request, timeoutMs: Int64(abemaRequestLimits().requestMs)) else { throw Unusable() }
        return try parse(body)
    }

    /// `item` is one of several, whose refusal gives nil.
    private func fetch(_ request: AbemaRequest, timeoutMs: Int64, item: Bool = false) async throws -> String? {
        guard let url = abemaRequestUrl(request: request), let operation = abemaRequestOperation(url: url),
            let maximum = abemaResponseBytes(operation: operation)
        else { throw Unusable() }
        return try await fetch(url, maximum: Int(maximum), timeoutMs: timeoutMs, item: item, bearer: true)
    }

    private func fetch(_ url: String, maximum: Int, timeoutMs: Int64, item: Bool, bearer: Bool) async throws -> String? {
        try admit(url, method: "GET")
        return try await text(
            .fetch(url: url, maximum: maximum, timeoutMs: Int(timeoutMs), item: item, bearer: bearer), maximum: maximum, item: item)
    }

    /// WKWebView does not show the app a page's requests, so each is asked
    /// about before the page is told to send it.
    private func admit(_ url: String?, method: String) throws {
        guard let url else { throw Unusable() }
        let answer = abemaMetadataAdmit(
            scope: scope, state: admission, url: url, mainFrame: false, method: method,
            preflight: AbemaMetadataPreflight(origin: nil, requestMethod: nil, requestHeaders: nil))
        admission = answer.state
        guard answer.admitted else { throw Unusable() }
    }

    private func text(_ step: AbemaPageStep, maximum: Int, item: Bool = false) async throws -> String? {
        do {
            return try await page.text(step, maximum: maximum, item: item)?.text
        } catch is AbemaPageReader.Stopped {
            throw await refusal()
        }
    }

    /// Why the page refused, as the core reads it: only a request's HTTP
    /// status says more than that the read failed.
    private func refusal() async -> any Error {
        if Task.isCancelled { return CancellationError() }
        let status: Status? = try? await page.answer(.status)
        guard let status, status.state == "REFUSED",
            let category = abemaMetadataRefusal(operation: scope.operation, failure: status.failure)
        else { return Unusable() }
        refused = category
        guard let read else { return Unusable() }
        let failure = abemaMetadataCategoryFailure(read: read, category: category)
        return CatalogRefusal(
            failure: failure, retryAtMs: failure == .rateLimited ? catalogRetryAtMs(retryAtMs: nil, nowWallMs: clock.wallMs()) : nil)
    }

    /// How the read ended with `error`: as the page said, or, where the page
    /// had no part in it, as the app did.
    func result(of error: any Error) -> String {
        if let refused { return refused }
        let failure = error is AbemaPageReader.Late ? "TIMEOUT" : error is AbemaPageEnded ? "RUNTIME" : "RESPONSE"
        return abemaMetadataRefusal(operation: scope.operation, failure: failure) ?? ""
    }

    // MARK: A TV sign-in's device link

    /// The guest's device challenge (#1989; Android's coordinator for
    /// `PREPARE_ACCOUNT_LINK`): the guest's own profile must name it; the
    /// page builds the device-authorization body with ABEMA's model, which
    /// the core checks before the page sends it; the core reads the
    /// challenge, and checks the token request body the page builds for it.
    func deviceLink() async throws -> AbemaPreparedDeviceLink {
        guard let guest else { throw Unusable() }
        let named = try await get(.profile(userId: guest.user)) { try abemaGuestProfileUserId(body: $0) }
        guard named == guest.user else { throw Unusable() }
        guard let body = try await page.call(.challengeBody(clientId: guest.user)) else { throw await refusal() }
        guard abemaChallengeBodyValid(body: body, clientId: guest.user) else { throw Unusable() }
        try admit(abemaRequestUrl(request: .deviceAuthorization), method: "POST")
        guard let challenge = try await text(.challenge, maximum: Int(abemaAccountBytes().responseBytes)) else { throw Unusable() }
        let deviceCode = try revealAbemaDeviceChallengeValue(body: challenge, field: .deviceCode)
        let expiresIn = try abemaDeviceChallengeExpiresIn(body: challenge)
        guard let tokenBody = try await page.call(.tokenBody(deviceCode: deviceCode, expiresIn: expiresIn)) else {
            throw await refusal()
        }
        guard abemaTokenBodyValid(body: tokenBody, clientId: guest.user, deviceCode: deviceCode) else { throw Unusable() }
        let link = AbemaPreparedDeviceLink(
            guestId: guest.user, guestBearer: guest.token, tokenBody: tokenBody,
            userCode: try revealAbemaDeviceChallengeValue(body: challenge, field: .userCode),
            verificationUri: try revealAbemaDeviceChallengeValue(body: challenge, field: .verificationUri), expiresIn: expiresIn)
        try await complete()
        return link
    }

    // MARK: A TV's ID and one-time password sign-in

    /// The guest, once its own profile names it (#2040; Android's
    /// coordinator for `PREPARE_ACCOUNT_VALIDATION`), fresh until
    /// `deadlineMs`.
    func signInGuest(deadlineMs: Int64) async throws -> AbemaSignInGuest {
        guard let guest else { throw Unusable() }
        let named = try await get(.profile(userId: guest.user)) { try abemaGuestProfileUserId(body: $0) }
        guard named == guest.user else { throw Unusable() }
        try await complete()
        return AbemaSignInGuest(guestId: guest.user, guestBearer: guest.token, deadlineMs: deadlineMs)
    }

    // MARK: Replay lengths

    /// How long finished broadcasts' replays are, and how many at the end were
    /// not started in time. ABEMA's own code picks each replay's manifest, as
    /// its player does, and the core reads its length; no media is read. A
    /// broadcast without one is left out.
    nonisolated func replayLengths(_ slots: [AbemaSlotKey]) async throws -> (lengths: [AbemaReplayLengthRead], unread: Int) {
        let limits = replayLengthLimits()
        let began = clock.monotonicMs()
        guard let client: Client = try await page.answer(.client) else { throw await refusal() }
        let tokenRequest = AbemaRequest.mediaToken(language: client.language, timeZone: client.timeZone)
        guard let body = try await fetch(tokenRequest, timeoutMs: limits.abemaRequestMs),
            let token = revealAbemaMediaToken(bodyText: body)
        else { throw Unusable() }
        let lengths = try await withThrowingTaskGroup(of: [AbemaReplayLengthRead].self) { group in
            for _ in 0..<limits.abemaWorkers {
                group.addTask {
                    var read: [AbemaReplayLengthRead] = []
                    while let index = await self.takeSlot(of: slots.count, began: began) {
                        if let seconds = try await self.replayLength(slots[index], mediaToken: token) {
                            read.append(AbemaReplayLengthRead(index: Int32(index), seconds: seconds))
                        }
                    }
                    return read
                }
            }
            return try await group.reduce(into: []) { $0 += $1 }
        }
        return (lengths, slots.count - (await nextSlot))
    }

    private func takeSlot(of count: Int, began: Int64) -> Int? {
        guard nextSlot < count, clock.monotonicMs() - began < replayLengthLimits().abemaStartMs else { return nil }
        defer { nextSlot += 1 }
        return nextSlot
    }

    private func replayLength(_ slot: AbemaSlotKey, mediaToken: String) async throws -> Int64? {
        let timeoutMs = replayLengthLimits().abemaRequestMs
        guard let body = try await fetch(.slot(slotId: slot.slotId), timeoutMs: timeoutMs, item: true),
            let replay = abemaReplayLengthSlot(
                bodyText: body, channelId: slot.channelId, slotId: slot.slotId, nowMs: clock.wallMs())
        else { return nil }
        guard
            let selected: Selected = try await page.answer(
                .select(playback: replay.playback, drm: replay.drm, slot: slot.slotId, mediaToken: mediaToken))
        else { throw await refusal() }
        guard let url = selected.uri, abemaReplayLengthManifest(value: url, slotId: slot.slotId, mediaToken: mediaToken),
            let manifest = try await fetch(
                url, maximum: Int(dashManifestLimits().bytes), timeoutMs: timeoutMs, item: true, bearer: false)
        else { return nil }
        return abemaManifestSeconds(text: manifest)
    }
}
