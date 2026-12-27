import Foundation
import TachiaiCore

/// Reads the configuration files the user chose, or opened in the app from
/// another one, which may be in that app or not downloaded yet. Some apps can
/// only hand over a copy, which iOS leaves unencrypted in one of this app's
/// inboxes and nothing else removes. A file that stays in another app is never
/// changed.
final class RouteFiles: @unchecked Sendable {
    /// Documents/Inbox is documented; the other one is where iOS has also been
    /// reported to leave copies.
    static let app = RouteFiles(inboxes: [
        .documentsDirectory.appending(path: "Inbox"),
        .temporaryDirectory.appending(path: "\(Bundle.main.bundleIdentifier ?? "")-Inbox"),
    ])

    private let inboxes: [URL]
    private let load: @Sendable (URL) async throws -> Data
    private let log: @Sendable (String) -> Void
    /// How often each file is being read.
    private var reading: [String: Int] = [:]
    private let lock = NSLock()

    init(
        inboxes: [URL], load: @escaping @Sendable (URL) async throws -> Data = Coordination.load,
        log: @escaping @Sendable (String) -> Void = RouteLog.write
    ) {
        self.inboxes = inboxes
        self.load = load
        self.log = log
    }

    /// Keeps a copy from being cleared until the `read` that must follow.
    func expect(_ file: URL) {
        lock.withLock { reading[Self.name(file), default: 0] += 1 }
    }

    /// The content of an expected file, whose copy is then deleted.
    func read(_ file: URL) async throws -> Data {
        defer { done(file) }
        let access = file.startAccessingSecurityScopedResource()
        defer { if access { file.stopAccessingSecurityScopedResource() } }
        return try await load(file)
    }

    private func done(_ file: URL) {
        let name = Self.name(file)
        lock.withLock {
            reading[name] = reading[name].flatMap { $0 > 1 ? $0 - 1 : nil }
            let folder = Self.folder(file)
            if reading[name] == nil, inboxes.contains(where: { $0.resolvingSymlinksInPath().path == folder }) { delete(file) }
        }
    }

    /// Deletes every copy that is not being read: one whose import ended with
    /// the app, or could not be deleted then.
    func clearCopies() {
        lock.withLock {
            for inbox in inboxes {
                let copies = try? FileManager.default.contentsOfDirectory(at: inbox, includingPropertiesForKeys: nil)
                for copy in copies ?? [] where reading[Self.name(copy)] == nil { delete(copy) }
            }
        }
    }

    /// One that stays is deleted the next time the copies are cleared.
    private func delete(_ copy: URL) {
        do { try FileManager.default.removeItem(at: copy) } catch CocoaError.fileNoSuchFile {} catch {
            log(RouteLog.event("IMPORT_COPY_LEFT"))
        }
    }

    private static func folder(_ file: URL) -> String { file.deletingLastPathComponent().resolvingSymlinksInPath().path }

    /// The file itself, also when it is a link to another one.
    private static func name(_ file: URL) -> String { "\(folder(file))/\(file.lastPathComponent)" }
}

/// `NSFileCoordinator`, which may be cancelled from any thread.
private final class Coordination: @unchecked Sendable {
    private let coordinator = NSFileCoordinator()
    private let queue = OperationQueue()

    /// One byte over the model's limit is enough for the model to refuse a
    /// file as too large.
    static func load(_ file: URL) async throws -> Data {
        let coordination = Coordination()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (done: CheckedContinuation<Data, any Error>) in
                coordination.read(file) { done.resume(with: $0) }
            }
        } onCancel: {
            coordination.cancel()
        }
    }

    func read(_ file: URL, _ done: @escaping @Sendable (Result<Data, any Error>) -> Void) {
        let intent = NSFileAccessIntent.readingIntent(with: file)
        coordinator.coordinate(with: [intent], queue: queue) { error in
            done(Result {
                if let error { throw error }
                let handle = try FileHandle(forReadingFrom: intent.url)
                defer { try? handle.close() }
                return try handle.read(upToCount: Int(modelLimits().routeImportLimit) + 1) ?? Data()
            })
        }
    }

    func cancel() { coordinator.cancel() }
}
