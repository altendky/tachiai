import Foundation
import TachiaiCore

/// Reads a configuration file the user chose, or opened in the app from
/// another one. The file may be in another app or not downloaded yet.
enum RouteFile {
    /// The file's content. One byte over the model's limit is enough for the
    /// model to refuse it as too large.
    static func read(_ file: URL) async throws -> Data {
        defer { removeCopy(file) }
        let access = file.startAccessingSecurityScopedResource()
        defer { if access { file.stopAccessingSecurityScopedResource() } }
        let coordination = Coordination()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (done: CheckedContinuation<Data, any Error>) in
                coordination.read(file) { done.resume(with: $0) }
            }
        } onCancel: {
            coordination.cancel()
        }
    }

    /// Some apps can only hand over a copy, which iOS leaves unencrypted in
    /// this app's inbox. Nothing else removes it.
    static func removeCopy(_ file: URL, inbox: URL = .documentsDirectory.appending(path: "Inbox")) {
        let copy = file.resolvingSymlinksInPath()
        guard copy.deletingLastPathComponent().path == inbox.resolvingSymlinksInPath().path else { return }
        try? FileManager.default.removeItem(at: copy)
    }
}

/// `NSFileCoordinator`, which may be cancelled from any thread.
private final class Coordination: @unchecked Sendable {
    private let coordinator = NSFileCoordinator()
    private let queue = OperationQueue()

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
