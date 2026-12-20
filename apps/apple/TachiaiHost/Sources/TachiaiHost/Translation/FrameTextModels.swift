import Foundation
import OSLog
import TachiaiCore

/// The text recognizer's models for text in the video (#1751): fetched,
/// checked and named by the core's rules (`frame_text_model_*`) and loaded
/// into the core's recognizer (`TextRecognizer`, PaddleOCR through ONNX
/// Runtime). The core's lifecycle (`frame_text_model_lifecycle_*`) decides
/// when they are downloaded or tried again. Models are fetched only while
/// Translate text in video is on
/// (`enabled`), from the address the core names, over the system network,
/// never a provider's route. This session alone follows the one redirect the
/// core allows (ModelScope's signed address on its download CDN); every other
/// download in the app still refuses redirects. Each file is checked against
/// the size and SHA-256 built into the core. Frames and text never pass
/// through here.
public actor FrameTextModels {
    /// The app's, so a download is made once.
    public static let shared = FrameTextModels()

    private let root: URL
    private let session: URLSession
    private let limits = frameTextModelLimits()
    private let set = frameTextModelSet()
    private let clock: @Sendable () -> Int64
    /// The download under way and the last failure.
    private let lifecycle = frameTextModelLifecycleNew()
    private var installing: Task<Void, any Error>?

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
        session = URLSession(configuration: configuration, delegate: FrameTextModelRedirects(), delegateQueue: nil)
    }

    /// Whether every model file is in place and checked.
    public var installed: Bool {
        let marker = try? String(contentsOf: url(set.directory).appending(path: "installed"), encoding: .utf8)
        return frameTextModelInstalled(set: set, marker: marker)
    }

    /// Fetches the models unless they are installed, then removes other
    /// sets.
    public func install(enabled: Bool) async throws {
        guard case .install(let next) = step(.install(installed: installed, enabled: enabled, nowMs: clock())) else {
            throw Failure.notDue
        }
        switch next {
        case .ready: return
        case .notDue: throw Failure.notDue
        case .wait:
            guard let running = installing else { throw Failure.notDue }
            return try await running.value
        case .download: break
        }
        let work = Task { try await download() }
        installing = work
        defer { installing = nil }
        do {
            try await work.value
            step(.installDone(ready: true, nowMs: clock()))
        } catch {
            step(.installDone(ready: false, nowMs: clock()))
            log("MODEL_FAILED")
            throw error
        }
        removeStale()
        log("MODEL_READY")
    }

    /// The installed models' paths, for `TextRecognizerModels`.
    public func files() throws -> (detection: String, recognition: String) {
        guard installed, let files = frameTextModelEngineFiles(set: set) else { throw Failure.notInstalled }
        return (url(files.detection).path, url(files.recognition).path)
    }

    private func download() async throws {
        let folder = url(set.directory)
        try? FileManager.default.removeItem(at: folder)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        var base = url(limits.directory)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? base.setResourceValues(values)
        do {
            for file in set.files { try await download(file) }
            try Data(frameTextModelInstalledText(set: set).utf8).write(to: folder.appending(path: "installed"), options: .atomic)
        } catch {
            try? FileManager.default.removeItem(at: folder)
            throw error
        }
    }

    /// Fetches one file to a temporary file, then copies it into place
    /// through the core, which checks its size and SHA-256.
    private func download(_ file: FrameTextModelFile) async throws {
        guard frameTextModelFetchAllowed(file: file), let address = URL(string: file.url) else { throw Failure.address }
        let (fetched, response) = try await session.download(from: address)
        defer { try? FileManager.default.removeItem(at: fetched) }
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw Failure.answer }
        let target = url(file.path)
        let partial = target.appendingPathExtension("part")
        FileManager.default.createFile(atPath: partial.path, contents: nil)
        let input = try FileHandle(forReadingFrom: fetched)
        let output = try FileHandle(forWritingTo: partial)
        defer {
            try? input.close()
            try? output.close()
        }
        let checking = frameTextModelDownloadNew(file: file)
        while true {
            let chunk = try input.read(upToCount: 1 << 20) ?? Data()
            let last = chunk.isEmpty
            _ = try frameTextModelDownloadPush(download: checking, bytes: chunk, last: last)
            try output.write(contentsOf: chunk)
            if last { break }
        }
        try output.close()
        try FileManager.default.moveItem(at: partial, to: target)
    }

    private func removeStale() {
        let base = url(limits.directory)
        let entries = ((try? FileManager.default.contentsOfDirectory(atPath: base.path)) ?? [])
            .map { "\(limits.directory)/\($0)" }
        for stale in frameTextModelStale(set: set, entries: entries) {
            try? FileManager.default.removeItem(at: url(stale))
        }
    }

    private func url(_ path: String) -> URL { root.appending(path: path) }

    /// Applies one operation to the lifecycle.
    @discardableResult
    private func step(_ operation: FrameTextModelLifecycleOperation) -> FrameTextModelLifecycleOutcome {
        frameTextModelLifecycleApply(state: lifecycle, operations: [operation])[0]
    }

    public enum Failure: Error {
        case address, answer, notDue, notInstalled
    }

    /// Debug builds name what happened to the models: bare states, never an
    /// address or text.
    private nonisolated func log(_ line: String) {
        #if DEBUG
        Logger(subsystem: "net.fstab.tachiai", category: "translation").notice("TachiaiFrameText \(line, privacy: .public)")
        #endif
    }
}

/// The model session's redirects: only those the core allows for the
/// models' own addresses (one, to ModelScope's download CDN). The address
/// carries a time-limited key and is never logged or kept.
final class FrameTextModelRedirects: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? {
        guard let from = response.url?.absoluteString, let to = request.url?.absoluteString,
              frameTextModelRedirectAllowed(set: frameTextModelSet(), from: from, to: to)
        else { return nil }
        return request
    }
}
