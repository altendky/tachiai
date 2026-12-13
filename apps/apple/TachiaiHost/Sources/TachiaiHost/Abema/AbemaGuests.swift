import Foundation
import TachiaiCore

/// Reads ABEMA's lists as a guest. Each read has a page and a guest of its
/// own, which end with it, as on Android.
struct AbemaGuests: Sendable {
    let helper: AbemaHelper
    let code: any AbemaCodeSource
    let pages: any AbemaPages
    let clock: AccountClock

    /// Signs a guest in, does `work` and ends the page, all within the core's
    /// time for one read.
    func read<Value: Sendable>(
        _ scope: AbemaMetadataScope, _ work: @escaping @Sendable (AbemaRun) async throws -> Value
    ) async throws(CatalogRefusal) -> Value {
        guard let policy = abemaMetadataCsp(scope: scope), let admission = abemaMetadataAdmissionStart(scope: scope),
            let operation = scope.operation.names
        else { throw CatalogRefusal(failure: .invalidInput) }
        let deadline = clock.monotonicMs() + Int64(abemaRequestLimits().metadataRunMs)
        do {
            let nonce = (0..<16).map { _ in String(format: "%02x", UInt8.random(in: 0...255)) }.joined()
            let page = try await pages.open(
                AbemaPageContents(
                    address: abemaMetadataRuntime().pageUrl, policy: policy,
                    scripts: helper.scripts(try await code.code(), nonce: nonce, operation: operation.page),
                    name: "__tachiaiGuest_\(nonce)"))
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
            } catch { ended = .failure(error) }
            await page.close()
            return try ended.get()
        } catch {
            throw error as? CatalogRefusal ?? CatalogRefusal(failure: .temporary)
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

    private struct Reply: Decodable {
        let state: String
        let length: Int?
    }

    private struct Client: Decodable {
        let language: String
        let timeZone: String
    }

    private struct Selected: Decodable { let uri: String? }

    /// The answer, or the page, was not usable.
    private struct Unusable: Error {}

    private let page: any AbemaPage
    private let scope: AbemaMetadataScope
    private let read: AbemaMetadataRead
    private var admission: AbemaMetadataAdmissionState
    private let clock: AccountClock
    private let deadline: Int64
    /// The broadcast whose replay length is read next.
    private var nextSlot = 0

    init(
        page: any AbemaPage, scope: AbemaMetadataScope, read: AbemaMetadataRead, admission: AbemaMetadataAdmissionState,
        clock: AccountClock, deadline: Int64
    ) {
        self.page = page
        self.scope = scope
        self.read = read
        self.admission = admission
        self.clock = clock
        self.deadline = deadline
    }

    // MARK: The guest

    func signIn() async throws {
        while true {
            // Nil until the page's script has run.
            let status: Status? = await answer(.status)
            switch status?.state {
            case nil, "WAITING", "MODULES": try await wait(100)
            case "READY":
                try admit(abemaRequestUrl(request: .guest), method: "POST")
                guard let body = try await text(.guest, maximum: Int(abemaResponseBytes(operation: .guest) ?? 0)) else { throw Unusable() }
                let user = try revealAbemaGuestValue(body: body, field: .userId)
                let token = try revealAbemaGuestValue(body: body, field: .accessToken)
                guard await page.call(.bind(user: user, token: token)) == "true" else { throw await refusal() }
                return
            default: throw await refusal()
            }
        }
    }

    /// The page's last check.
    func complete() async throws {
        guard await page.call(.complete) == "true" else { throw await refusal() }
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

    /// The answer of a request the page starts with `step`, in its pieces.
    private func text(_ step: AbemaPageStep, maximum: Int, item: Bool = false) async throws -> String? {
        guard let handle = await page.call(step).flatMap({ Int($0) }), handle > 0 else { throw await refusal() }
        while true {
            guard let reply: Reply = await answer(.reply(handle)) else { throw await refusal() }
            switch reply.state {
            case "PENDING": try await wait(20)
            case "DONE":
                guard let length = reply.length, (0...maximum).contains(length) else { throw Unusable() }
                var text = ""
                var units = 0
                while units < length {
                    guard let part = await page.call(.body(handle, from: units)), !part.isEmpty else { throw await refusal() }
                    text += part
                    units += part.utf16.count
                }
                guard units == length else { throw Unusable() }
                _ = await page.call(.release(handle))
                return text
            case "FAILED" where item:
                _ = await page.call(.release(handle))
                return nil
            default: throw await refusal()
            }
        }
    }

    private func wait(_ ms: Int64) async throws {
        guard clock.monotonicMs() + ms < deadline else { throw Unusable() }
        try await clock.sleep(ms)
    }

    private func answer<Value: Decodable>(_ step: AbemaPageStep) async -> Value? {
        await page.call(step).flatMap { try? JSONDecoder().decode(Value.self, from: Data($0.utf8)) }
    }

    /// Why the page refused, as the core reads it: only a request's HTTP
    /// status says more than that the read failed.
    private func refusal() async -> any Error {
        if Task.isCancelled { return CancellationError() }
        let status: Status? = await answer(.status)
        guard let status, status.state == "REFUSED",
            let category = abemaMetadataRefusal(operation: scope.operation, failure: status.failure)
        else { return Unusable() }
        let prefix = "GUEST_\(abemaMetadataOperationRules(operation: scope.operation).fetchPrefix ?? "")HTTP_"
        let http = category.hasPrefix(prefix) ? Int32(category.dropFirst(prefix.count)) : nil
        let failure = abemaMetadataReadFailure(read: read, httpStatus: http)
        return CatalogRefusal(
            failure: failure, retryAtMs: failure == .rateLimited ? catalogRetryAtMs(retryAtMs: nil, nowWallMs: clock.wallMs()) : nil)
    }

    // MARK: Replay lengths

    /// How long finished broadcasts' replays are, and how many at the end were
    /// not started in time. ABEMA's own code picks each replay's manifest, as
    /// its player does, and the core reads its length; no media is read. A
    /// broadcast without one is left out.
    nonisolated func replayLengths(_ slots: [AbemaSlotKey]) async throws -> (lengths: [AbemaReplayLengthRead], unread: Int) {
        let limits = replayLengthLimits()
        let began = clock.monotonicMs()
        guard let client: Client = await answer(.client) else { throw await refusal() }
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
            let selected: Selected = await answer(
                .select(playback: replay.playback, drm: replay.drm, slot: slot.slotId, mediaToken: mediaToken))
        else { throw await refusal() }
        guard let url = selected.uri, abemaReplayLengthManifest(value: url, slotId: slot.slotId, mediaToken: mediaToken),
            let manifest = try await fetch(
                url, maximum: Int(dashManifestLimits().bytes), timeoutMs: timeoutMs, item: true, bearer: false)
        else { return nil }
        return abemaManifestSeconds(text: manifest)
    }
}
