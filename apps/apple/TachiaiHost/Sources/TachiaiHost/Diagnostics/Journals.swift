import Foundation
import TachiaiCore
#if canImport(os)
import os
#endif

/// The app's failure and playback journals (Android's `FailureJournal`,
/// `PlaybackHealthJournal` and `TimingFailureJournal`): short files of closed
/// names, counts and times. The core defines every record, its text and its
/// bounds, and refuses anything else, so none can hold an address, a token, a
/// title or text from a video. The app keeps them to itself and out of
/// backups, and shows them nowhere.
///
/// Writing happens on a queue of its own and never throws to its caller:
/// diagnostics change nothing about playback.
public final class Journals: @unchecked Sendable {
    /// The files' names, as Android's.
    enum File: String {
        case failures = "failure-diagnostics.tsv"
        case health = "playback-health.tsv"
        case timing = "timing-failures.tsv"
    }

    private let directory: URL
    private let queue = DispatchQueue(label: "net.fstab.tachiai.journals", qos: .utility)
    private let limits = nativeHostLimits()
    private let lock = NSLock()
    /// The failures that wait to be written. The lock guards both.
    private var waiting: [FailureJournalObservation] = []
    private var writing = false
    /// Lines for the device's log; tests read them.
    private let log: @Sendable (String) -> Void

    public convenience init(directory: URL) { self.init(directory: directory, log: Self.write) }

    init(directory: URL, log: @escaping @Sendable (String) -> Void) {
        self.directory = directory
        self.log = log
    }

    /// An identifier as the failure journal takes it.
    static func newId() -> String { UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased() }

    // MARK: Adding records

    /// Adds a failure, or drops it when too many wait.
    func add(_ failure: FailureJournalObservation) {
        let (kept, starts) = lock.withLock { () -> (Bool, Bool) in
            guard waiting.count < Int(limits.failureJournalQueue) else { return (false, false) }
            waiting.append(failure)
            defer { writing = true }
            return (true, !writing)
        }
        if !kept { lost("JOURNAL_DROPPED") }
        if starts { queue.async { self.writeFailures() } }
    }

    func add(_ health: PlaybackHealthRecord) {
        queue.async { [self] in
            do {
                try update(.health, limit: playbackHealthJournalLimits().bytes) { text in
                    try playbackHealthJournalEncode(
                        records: playbackHealthJournalAppend(
                            records: text.map { try playbackHealthJournalDecode(text: $0) } ?? [], value: health))
                }
            } catch {
                log(viewerDiagnosticLine(diagnostic: .playbackHealthJournalUnavailable))
            }
        }
    }

    func add(_ timing: TimingFailureEvidence) {
        queue.async { [self] in
            do {
                try update(.timing, limit: timingFailureJournalLimits().bytes) { text in
                    try timingFailureJournalEncode(
                        records: timingFailureJournalAppend(
                            records: text.map { try timingFailureJournalDecode(text: $0) } ?? [], value: timing))
                }
            } catch {
                log(viewerDiagnosticLine(diagnostic: .timingEvidenceUnavailable))
            }
        }
    }

    /// Waits until everything added so far is written or lost.
    func flush() { queue.sync {} }

    /// The same before the app ends, for no longer than Android waits then.
    public func flushBeforeEnd() {
        let written = DispatchSemaphore(value: 0)
        queue.async { written.signal() }
        _ = written.wait(timeout: .now() + .milliseconds(Int(restartRelayLimits().journalFlushMs)))
    }

    // MARK: Writing

    private func writeFailures() {
        while true {
            let batch = lock.withLock { () -> [FailureJournalObservation] in
                let batch = Array(waiting.prefix(Int(limits.failureJournalBatch)))
                waiting.removeFirst(batch.count)
                writing = !batch.isEmpty
                return batch
            }
            guard !batch.isEmpty else { return }
            if write(batch) { continue }
            // One bad record must not lose the others.
            for failure in batch where batch.count == 1 || !write([failure]) { lost("JOURNAL_UNAVAILABLE") }
        }
    }

    private func write(_ failures: [FailureJournalObservation]) -> Bool {
        do {
            try update(.failures, limit: failureJournalLimits().bytes) { text in
                try failureJournalEncode(
                    records: failureJournalApply(
                        records: text.map { try failureJournalDecode(text: $0) } ?? [], observations: failures,
                        newIds: failures.map { _ in Self.newId() }))
            }
            return true
        } catch {
            return false
        }
    }

    /// Replaces a journal with what `change` makes of its text (nil: there is
    /// none yet). One that cannot be read is left as it is.
    private func update(_ file: File, limit: Int32, _ change: (String?) throws -> String) throws {
        try prepareDirectory()
        let url = url(file)
        let text = try change(read(url, limit: Int(limit)))
        let temporary = url.appendingPathExtension("new")
        try Data(text.utf8).write(to: temporary, options: .completeFileProtectionUntilFirstUserAuthentication)
        let handle = try FileHandle(forUpdating: temporary)
        defer { try? handle.close() }
        try handle.synchronize()
        guard rename(temporary.path, url.path) == 0 else { throw CocoaError(.fileWriteUnknown) }
    }

    func url(_ file: File) -> URL { directory.appendingPathComponent(file.rawValue) }

    private func read(_ url: URL, limit: Int) throws -> String? {
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        let content = try handle.read(upToCount: limit + 1) ?? Data()
        // One character for each byte: the core refuses all but plain text.
        guard content.count <= limit, let text = String(data: content, encoding: .isoLatin1) else {
            throw CocoaError(.fileReadCorruptFile)
        }
        return text
    }

    private func prepareDirectory() throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var directory = directory
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try directory.setResourceValues(values)
    }

    private func lost(_ event: String) { log(diagnosticEventLine(tag: .failureJournal, event: event, fields: [])) }

    private static func write(_ line: String) {
        #if canImport(os)
        Logger(subsystem: "net.fstab.tachiai", category: "journals").notice("\(line, privacy: .public)")
        #endif
    }
}
