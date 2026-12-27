import Foundation
import TachiaiCore
#if canImport(os)
import os
#endif

// Checking for a new JSA names list while the app is in the foreground
// (#1796, as Android's `JsaNamesUpdates.kt` does, #1752, user decision
// 2026-12-16): about once a day, directly over the device's normal network
// (no provider route), the JSA's English banzuke and then profile pages only
// for new or renamed rikishi, one request at a time. The shared core decides
// when a check is due, which requests to make, what each answer means, the
// list built from the answers, which lists to keep, how they are stored and
// the log line; this file makes the requests, stores the core's text in
// Application Support outside backups and swaps the app's sumo glossary.
// Answers are read only by the core's parsers and never stored or logged;
// only the names-only lists (rikishi id, kanji, kana, official romaji, basho)
// are kept. A failed check is quiet: the shipped and stored lists stay, and
// the core's back-off decides when to try again.

private let limits = jsaNamesUpdateLimits()

/// One request of a check: its answer's text, the server's refusal or a
/// network failure. `form` makes it a form POST, otherwise it is a GET.
typealias JsaNamesFetch = @Sendable (_ url: String, _ form: String?, _ maxBytes: Int32) async -> JsaNamesAnswer

/// One check: the core's requests (`jsaNamesCheckNext`: the six divisions of
/// the English banzuke, then the profile pages it wants), one at a time and
/// at least the core's interval apart, until it gives the outcome. Once
/// `active` says no, or a wait is cancelled, no further request is made; one
/// that has begun finishes, as on Android.
func jsaNamesCheck(
    _ lists: [GlossaryList], fetch: @escaping JsaNamesFetch, clock: AccountClock,
    active: @escaping @Sendable () -> Bool = { !Task.isCancelled }
) async -> JsaNamesCheckOutcome {
    var check = jsaNamesCheckStart(lists: lists)
    var lastStartMs: Int64?
    while true {
        switch jsaNamesCheckNext(run: check) {
        case .done(let outcome):
            return outcome
        case .request(let url, let form, let maxBytes):
            var answer = JsaNamesAnswer.stopped
            if active() {
                let wait = jsaNamesRequestWaitMs(lastStartMs: lastStartMs, nowMs: clock.monotonicMs())
                var waited = true
                if wait > 0 { waited = (try? await clock.sleep(wait)) != nil }
                if waited && active() {
                    lastStartMs = clock.monotonicMs()
                    // Not cancelled with its caller: the answer is still read.
                    answer = await Task { await fetch(url, form, maxBytes) }.value
                }
            }
            check = jsaNamesCheckAnswer(run: check, answer: answer)
        }
    }
}

/// One HTTPS request to the JSA over the device's normal network: no
/// provider route, redirects, caches or cookies, the core's generic
/// User-Agent, its timeouts and size limit. `URLSession` cannot time
/// connecting apart from waiting for the answer, so the longer of the two
/// limits applies to each, as for Twitch's requests.
let jsaNamesFetch: JsaNamesFetch = { url, form, maxBytes in
    guard let address = URL(string: url), address.scheme == "https" else { return .refused }
    var request = URLRequest(url: address)
    request.setValue(limits.userAgent, forHTTPHeaderField: "User-Agent")
    if let form {
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data(form.utf8)
    }
    do {
        let answer = try await sendOnce(
            request, through: .system, timeoutMs: Int64(max(limits.connectTimeoutMs, limits.readTimeoutMs)),
            budgetMs: nil, answerBytes: Int(maxBytes), reads: { $0 == 200 })
        guard answer.response.statusCode == 200, let body = answer.body else { return .refused }
        return .text(text: String(decoding: body, as: UTF8.self))
    } catch is URLError {
        return .unreached
    } catch {
        // A redirect, or no HTTP answer.
        return .refused
    }
}

/// The core's stored text in its own directory, outside backups, and a lock
/// file held for the length of a check, so only one check runs at a time.
final class JsaNamesStorage: Sendable {
    static let empty = JsaNamesStore(check: JsaNamesCheck(checkedAtEpochMs: nil, failures: 0), lists: [])

    let directory: URL

    init(directory: URL) { self.directory = directory }

    var file: URL { directory.appendingPathComponent("jsa-names.json") }
    private var lockFile: URL { directory.appendingPathComponent("jsa-names.lock") }

    /// What is stored, or nothing when there is none or it cannot be read.
    func read() -> JsaNamesStore {
        guard let handle = try? FileHandle(forReadingFrom: file) else { return Self.empty }
        defer { try? handle.close() }
        let limit = Int(limits.storeMaxBytes)
        guard let content = try? handle.read(upToCount: limit + 1), content.count <= limit else { return Self.empty }
        return jsaNamesStoreDecode(text: String(decoding: content, as: UTF8.self)) ?? Self.empty
    }

    /// Replaces what is stored at once: the new text is written beside it,
    /// synchronized and renamed over it.
    func write(_ store: JsaNamesStore) throws {
        try prepareDirectory()
        let temporary = file.appendingPathExtension("new")
        try Data(jsaNamesStoreEncode(store: store).utf8)
            .write(to: temporary, options: .completeFileProtectionUntilFirstUserAuthentication)
        let handle = try FileHandle(forUpdating: temporary)
        defer { try? handle.close() }
        try handle.synchronize()
        guard rename(temporary.path, file.path) == 0 else { throw CocoaError(.fileWriteUnknown) }
    }

    /// `action` while holding the check lock, or nil when another check
    /// holds it.
    func checking<T>(_ action: () async throws -> T) async throws -> T? {
        try prepareDirectory()
        let descriptor = open(lockFile.path, O_RDWR | O_CREAT | O_CLOEXEC, 0o600)
        guard descriptor >= 0 else { throw CocoaError(.fileWriteUnknown) }
        // Closing it releases the lock.
        defer { close(descriptor) }
        guard flock(descriptor, LOCK_EX | LOCK_NB) == 0 else { return nil }
        return try await action()
    }

    private func prepareDirectory() throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var directory = directory
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try directory.setResourceValues(values)
    }
}

/// The app's checks while it is in the foreground (Android's
/// `JsaNamesUpdates`): one at once when due, also at launch, then about once
/// a day. A stored list replaces the app's sumo glossary at once.
@MainActor
public final class JsaNamesUpdates {
    /// The app's, stored in Application Support.
    public static let app = JsaNamesUpdates(
        JsaNamesWorker(storage: JsaNamesStorage(directory: .applicationSupportDirectory.appending(path: "jsa-names"))))

    private let worker: JsaNamesWorker
    private var task: Task<Void, Never>?
    private var running = false

    init(_ worker: JsaNamesWorker) { self.worker = worker }

    /// The app is in the foreground: checks now if one is due, otherwise when
    /// it is.
    public func resume() {
        guard !running else { return }
        running = true
        let previous = task
        task = Task.detached(priority: .utility) { [worker] in
            // A check stopped by `pause` ends first.
            await previous?.value
            await worker.run()
        }
    }

    /// The app left the foreground: nothing more is requested; a check stops
    /// before its next request.
    public func pause() {
        running = false
        task?.cancel()
    }
}

/// What `JsaNamesUpdates` runs, apart from the main thread.
struct JsaNamesWorker: Sendable {
    let storage: JsaNamesStorage
    var fetch: JsaNamesFetch = jsaNamesFetch
    var clock: AccountClock = .device
    var glossary: SumoGlossary = .shared
    /// Lines for the device's log: Debug builds only.
    var log: @Sendable (String) -> Void = JsaNamesWorker.debugLog

    /// Steps until cancelled.
    func run() async {
        while !Task.isCancelled {
            let delay = await step()
            do { try await clock.sleep(delay) } catch { return }
        }
    }

    /// The stored lists in use, and a check when one is due. The milliseconds
    /// until the next step.
    func step() async -> Int64 {
        do {
            let stored = storage.read()
            glossary.use(stored.lists)
            let delay = jsaNamesCheckDelayMs(check: stored.check, nowEpochMs: clock.wallMs())
            if delay > 0 { return delay }
            let after = try await storage.checking { () async throws -> JsaNamesStore in
                // Another check may have ended since.
                let current = storage.read()
                if jsaNamesCheckDelayMs(check: current.check, nowEpochMs: clock.wallMs()) > 0 { return current }
                let started = clock.monotonicMs()
                let outcome = await jsaNamesCheck(current.lists, fetch: fetch, clock: clock)
                let checked = jsaNamesChecked(store: current, outcome: outcome, nowEpochMs: clock.wallMs())
                try storage.write(checked)
                log(jsaNamesCheckLine(
                    result: outcome.result, requests: outcome.requests, elapsedMs: clock.monotonicMs() - started))
                return checked
            }
            guard let after else { return limits.retryFirstMs }
            glossary.use(after.lists)
            return jsaNamesCheckDelayMs(check: after.check, nowEpochMs: clock.wallMs())
        } catch {
            // Quiet: the lists already in use stay, and the next try is a back-off away.
            log(jsaNamesErrorLine())
            return limits.retryFirstMs
        }
    }

    /// The result's name, the number of requests and the time taken; never
    /// a URL, a name or an answer.
    static let debugLog: @Sendable (String) -> Void = { line in
        #if DEBUG && canImport(os)
        Logger(subsystem: "net.fstab.tachiai", category: "translation").notice("\(line, privacy: .public)")
        #endif
    }
}
