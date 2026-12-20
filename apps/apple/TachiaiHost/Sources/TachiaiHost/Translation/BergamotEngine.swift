import Foundation
import OSLog
import TachiaiCore

/// The shared translator (#1751): Firefox's models, chosen, fetched, checked
/// and named by the core's rules (`translation_model_*`), translated with
/// the core's Bergamot (`TextTranslator`) and identified with the core's
/// language identification. The core's lifecycle
/// (`translation_model_lifecycle_*`) decides when the models list is
/// fetched, when a pair's sets are downloaded or tried again and which sets
/// stay loaded; this actor does the requests, the files and the engine
/// calls. Models are fetched only while a translation switch is on, from
/// Mozilla's servers the core names, over the system network, never a
/// provider's route, as Android's ML Kit models are. Text and translations
/// stay in memory; nothing here logs them.
public actor BergamotEngine: TextTranslationEngine {
    private let root: URL
    private let session: URLSession
    private let limits = translationModelLimits()
    private let clock: @Sendable () -> Int64

    /// The models list as fetched.
    private var records: String?
    private var recordsRead = false
    private var fetching: Task<Void, Never>?
    /// When to fetch the list, each pair's last failure, the downloads under
    /// way and which sets stay loaded.
    private let lifecycle = translationModelLifecycleNew()
    /// Each set's installation under way, by directory.
    private var installing: [String: Task<Void, any Error>] = [:]
    /// Loaded models by directory; the lifecycle names those to unload.
    private var translators: [String: TextTranslator] = [:]

    /// Models are kept under `root` (the app's Application Support), outside
    /// backups.
    public init(
        root: URL = .applicationSupportDirectory,
        clock: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }
    ) {
        self.root = root
        self.clock = clock
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = 60
        configuration.timeoutIntervalForResource = 30 * 60
        session = URLSession(configuration: configuration, delegate: NoRedirects(), delegateQueue: nil)
    }

    // MARK: TextTranslationEngine

    public nonisolated func identify(_ text: String) async -> String? { translationIdentify(text: text) }

    public func supports(target: String, enabled: Bool) async -> Bool? {
        guard let records = await recordsList(enabled: enabled) else { return nil }
        return try? translationModelTargetSupported(records: records, target: target, lowMemory: true)
    }

    public func supports(source: String, target: String, enabled: Bool) async -> Bool? {
        guard let records = await recordsList(enabled: enabled) else { return nil }
        guard let choice = try? choice(records, source, target) else { return nil }
        if case .unsupported = choice { return false }
        return true
    }

    public func prepare(source: String, target: String, enabled: Bool) async throws {
        do {
            for set in try await sets(source, target, enabled: enabled) {
                try await install(set, source: source, target: target, enabled: enabled)
            }
            step(.prepareDone(source: source, target: target, ready: true, nowMs: clock()))
        } catch {
            step(.prepareDone(source: source, target: target, ready: false, nowMs: clock()))
            log("MODEL_FAILED")
            throw error
        }
    }

    public func translate(_ text: String, source: String, target: String) async throws -> String {
        var shown = text
        for set in try await sets(source, target, enabled: false) {
            let translator = try load(set)
            guard let next = try translator.translate(texts: [shown]).first else { throw Failure.translate }
            shown = next
        }
        return shown
    }

    // MARK: The models list

    /// The list as stored, fetched again when the lifecycle says so (once a
    /// week while a switch is on).
    private func recordsList(enabled: Bool) async -> String? {
        if !recordsRead {
            recordsRead = true
            var fetchedMs: Int64?
            let file = url(limits.recordsPath)
            if let data = try? Data(contentsOf: file), let text = String(data: data, encoding: .utf8) {
                records = text
                fetchedMs = (try? file.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate)
                    .map { Int64($0.timeIntervalSince1970 * 1000) }
            }
            step(.recordsStored(fetchedAtMs: fetchedMs))
        }
        guard case .records(let next) = step(.records(enabled: enabled, nowMs: clock())) else { return records }
        switch next {
        case .keep: break
        case .wait: await fetching?.value
        case .fetch:
            let work = Task { await fetchRecords() }
            fetching = work
            await work.value
            fetching = nil
        }
        return records
    }

    /// Fetches the list, keeps it only when the core accepts it, then tells
    /// the lifecycle.
    private func fetchRecords() async {
        do {
            guard let address = URL(string: limits.recordsUrl) else { throw Failure.address }
            let (data, response) = try await session.data(from: address)
            guard (response as? HTTPURLResponse)?.statusCode == 200, let text = translationModelRecordsAccepted(body: data)
            else { throw Failure.answer }
            try directory(url(limits.directory))
            try data.write(to: url(limits.recordsPath), options: .atomic)
            records = text
            step(.recordsDone(fetched: true, nowMs: clock()))
            log("RECORDS_READY")
        } catch {
            step(.recordsDone(fetched: false, nowMs: clock()))
            log("RECORDS_FAILED")
        }
    }

    private func choice(_ records: String, _ source: String, _ target: String) throws -> TranslationModelChoice {
        try translationModelChoice(
            records: records, source: translationModelLanguage(language: source), target: target, lowMemory: true)
    }

    private func sets(_ source: String, _ target: String, enabled: Bool) async throws -> [TranslationModelSet] {
        guard let records = await recordsList(enabled: enabled) else { throw Failure.noList }
        guard case .sets(let sets) = try choice(records, source, target) else { throw Failure.unsupported }
        return sets
    }

    // MARK: The files

    /// Downloads and checks a set's files unless its marker says they are in
    /// place, when the lifecycle allows, then removes the pair's other
    /// versions.
    private func install(_ set: TranslationModelSet, source: String, target: String, enabled: Bool) async throws {
        let outcome = step(
            .install(
                source: source, target: target, directory: set.directory, installed: installed(set), enabled: enabled,
                nowMs: clock()))
        guard case .install(let next) = outcome else { throw Failure.notDue }
        switch next {
        case .ready: return
        case .notDue: throw Failure.notDue
        case .wait:
            guard let running = installing[set.directory] else { throw Failure.notDue }
            return try await running.value
        case .download: break
        }
        let work = Task { try await download(set) }
        installing[set.directory] = work
        defer {
            installing[set.directory] = nil
            step(.installDone(directory: set.directory))
        }
        try await work.value
        removeStale(set)
        log("MODEL_READY")
    }

    private func installed(_ set: TranslationModelSet) -> Bool {
        let marker = try? String(contentsOf: url(set.directory).appending(path: "installed"), encoding: .utf8)
        return translationModelInstalled(set: set, marker: marker)
    }

    private func download(_ set: TranslationModelSet) async throws {
        let folder = url(set.directory)
        try? FileManager.default.removeItem(at: folder)
        try directory(folder)
        do {
            for file in set.files { try await download(file) }
            try Data(translationModelInstalledText(set: set).utf8).write(to: folder.appending(path: "installed"), options: .atomic)
        } catch {
            try? FileManager.default.removeItem(at: folder)
            throw error
        }
    }

    /// Fetches one file compressed to a temporary file, then decompresses it
    /// through the core, which checks both forms' sizes and SHA-256.
    private func download(_ file: TranslationModelFile) async throws {
        guard translationModelFetchAllowed(file: file), let address = URL(string: file.url) else { throw Failure.address }
        let (fetched, response) = try await session.download(from: address)
        defer { try? FileManager.default.removeItem(at: fetched) }
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw Failure.answer }
        let size = (try? fetched.resourceValues(forKeys: [.fileSizeKey]).fileSize).map(Int64.init)
        guard translationModelFetchedAccepted(file: file, size: size) else { throw Failure.answer }
        let target = url(file.path)
        let partial = target.appendingPathExtension("part")
        FileManager.default.createFile(atPath: partial.path, contents: nil)
        let input = try FileHandle(forReadingFrom: fetched)
        let output = try FileHandle(forWritingTo: partial)
        defer {
            try? input.close()
            try? output.close()
        }
        let checking = translationModelDownloadNew(file: file)
        while true {
            let chunk = try input.read(upToCount: 1 << 20) ?? Data()
            let last = chunk.isEmpty
            try output.write(contentsOf: try translationModelDownloadPush(download: checking, bytes: chunk, last: last))
            if last { break }
        }
        try output.close()
        try FileManager.default.moveItem(at: partial, to: target)
    }

    /// Removes the pair's other versions, and entries whose names no set has.
    private func removeStale(_ set: TranslationModelSet) {
        let base = url(limits.directory)
        let pairs = (try? FileManager.default.contentsOfDirectory(atPath: base.path)) ?? []
        var found: [String] = []
        for pair in pairs {
            var isDirectory: ObjCBool = false
            guard FileManager.default.fileExists(atPath: base.appending(path: pair).path, isDirectory: &isDirectory),
                  isDirectory.boolValue
            else { continue }
            for version in (try? FileManager.default.contentsOfDirectory(atPath: base.appending(path: pair).path)) ?? [] {
                found.append("\(limits.directory)/\(pair)/\(version)")
            }
        }
        for stale in translationModelStale(sets: [set], directories: found) {
            unload(step(.removed(directory: stale)))
            try? FileManager.default.removeItem(at: url(stale))
        }
    }

    // MARK: Loaded models

    private func load(_ set: TranslationModelSet) throws -> TextTranslator {
        if case .load(.loaded) = step(.load(directory: set.directory)), let translator = translators[set.directory] {
            return translator
        }
        guard installed(set), let files = translationModelEngineFiles(set: set) else { throw Failure.notInstalled }
        let translator = try TextTranslator(
            files: TextTranslatorFiles(
                model: url(files.model).path, shortlist: url(files.shortlist).path,
                sourceVocabulary: url(files.sourceVocabulary).path, targetVocabulary: url(files.targetVocabulary).path))
        translators[set.directory] = translator
        unload(step(.loaded(directory: set.directory)))
        return translator
    }

    /// Unloads the sets the lifecycle names.
    private func unload(_ outcome: TranslationModelLifecycleOutcome) {
        guard case .unload(let directories) = outcome else { return }
        for directory in directories { translators.removeValue(forKey: directory)?.unload() }
    }

    /// Applies one operation to the lifecycle.
    @discardableResult
    private func step(_ operation: TranslationModelLifecycleOperation) -> TranslationModelLifecycleOutcome {
        translationModelLifecycleApply(state: lifecycle, operations: [operation])[0]
    }

    // MARK: Storage

    private func url(_ path: String) -> URL { root.appending(path: path) }

    /// Creates the folder, and keeps the models out of backups.
    private func directory(_ folder: URL) throws {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        var base = url(limits.directory)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? base.setResourceValues(values)
    }

    private enum Failure: Error {
        case address, answer, noList, unsupported, notDue, notInstalled, translate
    }

    /// Debug builds name what happened to the models: bare states, never a
    /// language, address or text.
    private nonisolated func log(_ line: String) {
        #if DEBUG
        Logger(subsystem: "net.fstab.tachiai", category: "translation").notice("TachiaiTranslation \(line, privacy: .public)")
        #endif
    }
}

/// Model downloads follow no redirect: every address is the one the core
/// named.
final class NoRedirects: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? { nil }
}
