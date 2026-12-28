import CryptoKit
import Foundation
import TachiaiCore

// Stored records, as Android's PrivateSecretStore keeps them: one AES-256-GCM
// file per record under its own key, outside backups, replaced atomically.
// A record that cannot be read is an error; only an absent file is no record.
// Nothing here logs, falls back to plaintext or resets a record. The iPhone
// app and its Share extension keep the same records (#1841), so each change
// holds a lock on a file that both processes open.

/// One stored record: its name, which is its file, key and binding, and the
/// largest content it may hold.
public struct Record: Sendable {
    let name: String
    let limit: Int

    init(_ name: String, limit: UInt32) {
        self.name = name
        self.limit = Int(limit)
    }

    /// The shared model's documents that exist once (Android's MODEL_* slots),
    /// each bounded by its own document's limit.
    public static let providerRegistry = Record("model-provider-registry", limit: documentByteLimits().providerRegistry)
    public static let viewerSelection = Record("model-viewer-selection", limit: documentByteLimits().viewerSelection)
    public static let textSettings = Record("model-text-settings", limit: documentByteLimits().textSettings)
    public static let pairOffsets = Record("model-pair-offsets", limit: documentByteLimits().pairOffsets)
    public static let replayPositions = Record("model-replay-positions", limit: documentByteLimits().replayPositions)
    public static let routeInventory = Record("model-route-inventory", limit: documentByteLimits().routeInventory)
    /// The sign-in page's Translate checkbox, as this device last left it (#1936).
    static let signInSettings = Record("model-sign-in-settings", limit: documentByteLimits().signInSettings)
    /// ABEMA's renewal plans: the core's ledger document, as Android's
    /// `AbemaRenewalJobLedger` file holds it (#1777).
    static let abemaRenewalJobs = Record("model-abema-renewal-jobs", limit: UInt32(abemaRenewalLedgerLimits().bytes))
    /// What Tachiai last read from providers, with read times (#1995): a
    /// cache of provider titles, availability and lengths; no credentials.
    static let providerData = Record("model-provider-data", limit: documentByteLimits().providerData)

    /// One provider instance's configured streams.
    static func streamList(_ instance: String) -> Record {
        Record("model-stream-list-\(instance)", limit: documentByteLimits().streamList)
    }

    /// One instance's Twitch account.
    static func twitchGrant(_ instance: String) -> Record {
        Record("model-twitch-grant-\(instance)", limit: documentByteLimits().twitchGrant)
    }

    /// One instance's ABEMA account.
    static func abemaGrant(_ instance: String) -> Record {
        Record("model-abema-grant-\(instance)", limit: documentByteLimits().abemaGrant)
    }
}

/// Why a record could not be read or written. It says nothing about the
/// content, so a caller may report or log it.
public enum RecordError: Error, Equatable {
    /// The content is over the record's limit.
    case tooLarge
    /// A record is stored, but its key is gone.
    case keyMissing
    /// The key could not be used now, for example before the first unlock
    /// after a restart.
    case keyUnavailable(status: Int32)
    /// The file could not be read or written.
    case fileUnavailable
    /// The file is not a record this key wrote under this name.
    case unreadable
}

/// Where record keys are kept. Tests substitute a dictionary.
public protocol RecordKeys: Sendable {
    /// The record's key, or nil when there is none. Any other failure throws.
    func find(_ name: String) throws(RecordError) -> SymmetricKey?
    /// Stores a new key for a record that has none.
    func create(_ name: String) throws(RecordError) -> SymmetricKey
    /// Removes the record's key, if there is one.
    func delete(_ name: String) throws(RecordError)
}

/// Reads and writes records in one directory, one operation at a time. A
/// change (a write, an update, a deletion or a clearing mark) also takes turns
/// with the other processes that keep records there: it holds a lock on the
/// file beside the directory (`<directory>.lock`, the one `RecordMove` holds
/// while it moves them) from its read to its write, and never across a
/// suspension, since iOS ends an app that is suspended while it holds a lock
/// on a file in a shared container. A read takes no lock: each file is
/// replaced whole by a rename.
public actor RecordStore {
    private static let version: UInt8 = 1
    // The version, the nonce and the authentication tag.
    private static let overhead = 1 + 12 + 16

    private let directory: URL
    private let keys: any RecordKeys
    /// The records whose clearing began, also when its mark could not be
    /// written.
    private var clearings: Set<String> = []

    public init(directory: URL, keys: any RecordKeys) {
        self.directory = directory
        self.keys = keys
    }

    /// The record's content, or nil when none is stored.
    public func read(_ record: Record) throws(RecordError) -> Data? {
        guard let envelope = try readEnvelope(record) else { return nil }
        // A missing key is never replaced here: that would make an unreadable
        // record look like no record.
        guard let key = try keys.find(record.name) else { throw .keyMissing }
        guard envelope.first == Self.version,
              let box = try? AES.GCM.SealedBox(combined: envelope.dropFirst()),
              let content = try? AES.GCM.open(box, using: key, authenticating: binding(record))
        else { throw .unreadable }
        return content
    }

    /// Replaces the record. An interrupted write leaves the earlier one, and
    /// a stored record whose key is gone is never written over.
    public func write(_ content: Data, to record: Record) throws(RecordError) {
        let lock = try lockChanges()
        defer { close(lock) }
        try write(content, to: record, replacing: false)
    }

    /// Replaces the record with what `change` makes of its content (nil: none
    /// is stored), or leaves it when `change` gives no content, with no other
    /// read or write of it between. Only `replacing`, for what the user asked
    /// to replace, also writes over a record that cannot be read: `change`
    /// then gets the error.
    func update<T: Sendable>(
        _ record: Record, replacing: Bool = false,
        _ change: @Sendable (Result<Data?, RecordError>) throws -> (Data?, T)
    ) throws -> T {
        let lock = try lockChanges()
        defer { close(lock) }
        return try updateLocked(record, replacing: replacing, change)
    }

    /// `update` of `first`, and then of `second` with what the first change
    /// gave, holding the one lock from the first read to the second write,
    /// so that no other change, in this process or another, comes between
    /// them. `next` also gets the error when `second` cannot be read, and
    /// should then give no content. A failure of the second leaves the first
    /// written.
    func update<T: Sendable, U: Sendable>(
        _ first: Record, replacing: Bool = false,
        _ change: @Sendable (Result<Data?, RecordError>) throws -> (Data?, T),
        then second: Record, _ next: @Sendable (Result<Data?, RecordError>, T) throws -> (Data?, U)
    ) throws -> U {
        let lock = try lockChanges()
        defer { close(lock) }
        let given = try updateLocked(first, replacing: replacing, change)
        let stored: Result<Data?, RecordError>
        do throws(RecordError) { stored = .success(try read(second)) } catch { stored = .failure(error) }
        let (content, result) = try next(stored, given)
        if let content { try write(content, to: second, replacing: false) }
        return result
    }

    private func updateLocked<T: Sendable>(
        _ record: Record, replacing: Bool,
        _ change: (Result<Data?, RecordError>) throws -> (Data?, T)
    ) throws -> T {
        let stored: Result<Data?, RecordError>
        do throws(RecordError) { stored = .success(try read(record)) } catch {
            guard replacing else { throw error }
            stored = .failure(error)
        }
        let (content, result) = try change(stored)
        if let content { try write(content, to: record, replacing: replacing) }
        return result
    }

    private func write(_ content: Data, to record: Record, replacing: Bool) throws(RecordError) {
        guard content.count <= record.limit else { throw .tooLarge }
        let key: SymmetricKey
        if let stored = try keys.find(record.name) {
            key = stored
        } else {
            guard replacing || !FileManager.default.fileExists(atPath: file(record).path) else { throw .keyMissing }
            key = try keys.create(record.name)
        }
        // A fresh random nonce each time. `combined` exists for a 12-byte nonce.
        guard let sealed = try? AES.GCM.seal(content, using: key, authenticating: binding(record)).combined
        else { throw .unreadable }
        try files {
            try prepareDirectory()
            let temporary = temporaryFile(record)
            try (Data([Self.version]) + sealed).write(to: temporary, options: Self.protection)
            let handle = try FileHandle(forUpdating: temporary)
            defer { try? handle.close() }
            try handle.synchronize()
            guard rename(temporary.path, file(record).path) == 0 else { throw RecordError.fileUnavailable }
            try syncDirectory()
        }
    }

    /// Removes the record and then its key, so a later read finds no record.
    public func delete(_ record: Record) throws(RecordError) {
        let lock = try lockChanges()
        defer { close(lock) }
        try files {
            for url in [file(record), temporaryFile(record)] where FileManager.default.fileExists(atPath: url.path) {
                try FileManager.default.removeItem(at: url)
            }
        }
        try keys.delete(record.name)
    }

    /// Whether `record` is marked as being cleared. The mark is a file of its
    /// own, so it holds when the record cannot be written or read. If the mark
    /// itself cannot be written, it holds until the app ends.
    func clearing(_ record: Record) -> Bool {
        clearings.contains(record.name) || FileManager.default.fileExists(atPath: clearingFile(record).path)
    }

    /// Marks `record` as being cleared, or as cleared.
    func setClearing(_ record: Record, _ clearing: Bool) throws(RecordError) {
        if clearing { clearings.insert(record.name) }
        let lock = try lockChanges()
        defer { close(lock) }
        try files {
            let mark = clearingFile(record)
            if clearing {
                try prepareDirectory()
                try Data().write(to: mark, options: Self.protection)
                try syncDirectory()
            } else if FileManager.default.fileExists(atPath: mark.path) {
                try FileManager.default.removeItem(at: mark)
                try syncDirectory()
            }
        }
        if !clearing { clearings.remove(record.name) }
    }

    /// Returns once the reads and writes asked for before it are done.
    func settled() {}

    // Readable from the first unlock after a restart, as the keys are.
    private static let protection: Data.WritingOptions = .completeFileProtectionUntilFirstUserAuthentication

    private func file(_ record: Record) -> URL { directory.appendingPathComponent("\(record.name).enc") }
    private func temporaryFile(_ record: Record) -> URL { directory.appendingPathComponent("\(record.name).enc.new") }
    private func clearingFile(_ record: Record) -> URL { directory.appendingPathComponent("\(record.name).clearing") }
    // Ties a file to its name: one record's file cannot stand in for another's.
    private func binding(_ record: Record) -> Data { Data("net.fstab.tachiai:\(record.name):v1".utf8) }

    /// Waits for the other processes' changes and holds theirs off until the
    /// returned descriptor is closed. Its file is created beside the
    /// directory, which a change need not create.
    private func lockChanges() throws(RecordError) -> Int32 {
        let parent = directory.deletingLastPathComponent()
        let descriptor: Int32 = try files {
            try FileManager.default.createDirectory(at: parent, withIntermediateDirectories: true)
            let descriptor = open(
                parent.appendingPathComponent(directory.lastPathComponent + ".lock").path, O_RDWR | O_CREAT | O_CLOEXEC, 0o600)
            guard descriptor >= 0 else { throw RecordError.fileUnavailable }
            return descriptor
        }
        while flock(descriptor, LOCK_EX) != 0 {
            guard errno == EINTR else {
                close(descriptor)
                throw .fileUnavailable
            }
        }
        return descriptor
    }

    private func readEnvelope(_ record: Record) throws(RecordError) -> Data? {
        try files {
            let handle: FileHandle
            do {
                handle = try FileHandle(forReadingFrom: file(record))
            } catch let error as CocoaError where [.fileNoSuchFile, .fileReadNoSuchFile].contains(error.code) {
                return nil
            }
            defer { try? handle.close() }
            let largest = record.limit + Self.overhead
            let envelope = try handle.read(upToCount: largest + 1) ?? Data()
            guard envelope.count <= largest else { throw RecordError.unreadable }
            return envelope
        }
    }

    // The directory carries the exclusion from backups: replacing a file would
    // drop one set on the file itself.
    private func prepareDirectory() throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var directory = directory
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try directory.setResourceValues(values)
    }

    // Until the directory is on disk too, a power loss may bring an earlier
    // file back, and with it a refresh token already used.
    private func syncDirectory() throws {
        let descriptor = open(directory.path, O_RDONLY)
        guard descriptor >= 0 else { throw RecordError.fileUnavailable }
        defer { close(descriptor) }
        #if canImport(Darwin)
        // `fsync` alone may leave the change in the drive's own cache.
        if fcntl(descriptor, F_FULLFSYNC) == 0 { return }
        #endif
        guard fsync(descriptor) == 0 else { throw RecordError.fileUnavailable }
    }

    private func files<T>(_ operation: () throws -> T) throws(RecordError) -> T {
        do { return try operation() } catch let error as RecordError { throw error } catch { throw .fileUnavailable }
    }
}
