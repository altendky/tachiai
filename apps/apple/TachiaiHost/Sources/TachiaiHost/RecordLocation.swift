import Foundation
import TachiaiCore
#if canImport(os)
import os
#endif

// Where the iPhone app keeps its records (#1841): in its App Group's
// container, with their keys in the group's Keychain access group, so that
// its Share extension can read them too. The records were in the app's own
// Application Support and default Keychain group before; they are moved once.
// A record's file is bound to its name, not its place, so a moved file reads
// as before. Nothing here reads, changes or logs a record's content.

/// Where a record store keeps its files and keys.
public struct RecordLocation: Sendable {
    public let directory: URL
    public let keys: KeychainRecordKeys

    /// The app's records: in its App Group, moved there first if they are not
    /// yet. Without a group (a signing that has none) or when the move failed,
    /// they stay in the app's own Application Support and Keychain group,
    /// and a later launch moves them.
    public static func app(group: AppGroup? = AppGroup.app) -> RecordLocation {
        let own = RecordLocation(
            directory: .applicationSupportDirectory.appending(path: "records"), keys: KeychainRecordKeys())
        guard let group else {
            log("PLACE", [name(.outcome, "PRIVATE"), name(.reason, "NO_APP_GROUP")])
            return own
        }
        let shared = inGroup(group)
        let outcome = RecordMove.run(
            from: own.directory, to: shared.directory, keys: KeychainRecordKeyMove(group: group.identifier)
        ) { store, error in
            if let error {
                log("LEFTOVER", [name(.store, store.rawValue), name(.failure, failureName(error))])
            } else {
                log("KEPT", [name(.store, store.rawValue)])
            }
        }
        switch outcome {
        case .moved(let files, let keys):
            log("MOVED", [name(.store, RecordMove.Part.keys.rawValue), count(keys)])
            log("MOVED", [name(.store, RecordMove.Part.files.rawValue), count(files)])
        case .alreadyMoved:
            break
        case .failed(let part, let error):
            log("PLACE", [
                name(.outcome, "PRIVATE"), name(.reason, "MOVE_FAILED"), name(.stage, part.rawValue),
                name(.failure, failureName(error)),
            ])
            return own
        }
        log("PLACE", [name(.outcome, "APP_GROUP")])
        return shared
    }

    /// The app's records as its Share extension reads and changes them: in
    /// the App Group, once the app has moved them there. Nil until then, and
    /// without a group: only the app moves its records, and the extension
    /// neither reads their old place nor creates the new one, which would
    /// make the app's move take the records for moved.
    public static func share(group: AppGroup? = AppGroup.app) -> RecordLocation? {
        guard let group else {
            debugLog("PLACE", [name(.outcome, "NONE"), name(.reason, "NO_APP_GROUP")])
            return nil
        }
        let shared = inGroup(group)
        // The move's rename makes the directory; there is none before it.
        guard FileManager.default.fileExists(atPath: shared.directory.path) else {
            debugLog("PLACE", [name(.outcome, "NONE"), name(.reason, "NOT_MOVED")])
            return nil
        }
        debugLog("PLACE", [name(.outcome, "APP_GROUP")])
        return shared
    }

    /// The files in the group's container, the keys in its access group.
    private static func inGroup(_ group: AppGroup) -> RecordLocation {
        RecordLocation(
            directory: group.container.appending(path: "Library/Application Support/records"),
            keys: KeychainRecordKeys(accessGroup: group.identifier))
    }

    /// As `log`, in Debug builds only.
    private static func debugLog(_ event: String, _ fields: [DiagnosticField]) {
        #if DEBUG
        log(event, fields)
        #endif
    }

    private static func name(_ key: DiagnosticKey, _ value: String) -> DiagnosticField {
        DiagnosticField(key: key, value: .name(value: value))
    }

    private static func count(_ value: Int) -> DiagnosticField {
        DiagnosticField(key: .count, value: .number(value: Int64(value)))
    }

    private static func failureName(_ error: RecordError) -> String {
        switch error {
        case .tooLarge: "TOO_LARGE"
        case .keyMissing: "KEY_MISSING"
        case .keyUnavailable: "KEY_UNAVAILABLE"
        case .fileUnavailable: "FILE_UNAVAILABLE"
        case .unreadable: "UNREADABLE"
        }
    }

    /// A line in the device's log, of names and counts alone; the core writes it.
    private static func log(_ event: String, _ fields: [DiagnosticField]) {
        let line = diagnosticEventLine(tag: .recordStorage, event: event, fields: fields)
        #if canImport(os)
        Logger(subsystem: "net.fstab.tachiai", category: "records").notice("\(line, privacy: .public)")
        #endif
    }
}

/// Moves record keys into an access group. The Keychain's is
/// `KeychainRecordKeyMove`; tests use a stand-in.
protocol RecordKeyMove {
    /// Replaces the group's keys with copies of those outside it, each read
    /// back, and returns how many it copied.
    func copyIntoGroup() throws(RecordError) -> Int
    /// Removes the group's keys: copies that were not put to use.
    func removeInGroup() throws(RecordError)
    /// Removes each key outside the group whose copy in the group holds the
    /// same key, once the copies are in use. A key without such a copy, as a
    /// build without the group may have written since, stays.
    func removeOutsideGroup() throws(RecordError)
}

/// Moves a record directory and its keys once, so that an interruption at any
/// point leaves the records readable in one place or the other:
/// 1. The keys are copied into the group, and the files into a staging
///    directory beside the new one; each copy is read back.
/// 2. Renaming the staging directory to the new one commits the move. Until
///    then the old place is the one in use, and a failure removes the copies.
/// 3. Then the old directory is renamed aside and removed, and so are the old
///    keys that have their copies. If that fails, each later run tries again.
/// An old directory found again after the move, as a build without the group
/// may have written since, is kept and reported, never removed. Only the app
/// moves its records: an extension's own Application Support holds none of
/// them. A lock in the new directory's parent keeps two of its processes
/// from moving at once.
enum RecordMove {
    enum Outcome: Equatable {
        /// Moved now: how many files and keys.
        case moved(files: Int, keys: Int)
        /// Moved by an earlier run, or by another process meanwhile.
        case alreadyMoved
        /// Not moved; the old place is still the one in use.
        case failed(Part, RecordError)
    }

    /// What a failure was in, written in the device's log.
    enum Part: String, Sendable {
        case keys = "KEYS"
        case files = "FILES"
    }

    // Readable from the first unlock after a restart, as RecordStore writes.
    private static let protection: Data.WritingOptions = .completeFileProtectionUntilFirstUserAuthentication

    static func run(
        from old: URL, to new: URL, keys: some RecordKeyMove, leftover: (Part, RecordError?) -> Void
    ) -> Outcome {
        let manager = FileManager.default
        if manager.fileExists(atPath: new.path) {
            removeLeftovers(old, keys: keys, leftover: leftover)
            return .alreadyMoved
        }
        let parent = new.deletingLastPathComponent()
        let staging = parent.appending(path: new.lastPathComponent + ".moving")
        let lock: Int32
        do {
            try manager.createDirectory(at: parent, withIntermediateDirectories: true)
            lock = open(parent.appending(path: new.lastPathComponent + ".lock").path, O_RDWR | O_CREAT, 0o600)
            guard lock >= 0 else { return .failed(.files, .fileUnavailable) }
        } catch {
            return .failed(.files, .fileUnavailable)
        }
        defer { close(lock) }
        guard flock(lock, LOCK_EX) == 0 else { return .failed(.files, .fileUnavailable) }
        if manager.fileExists(atPath: new.path) {
            removeLeftovers(old, keys: keys, leftover: leftover)
            return .alreadyMoved
        }
        // What an interrupted move left.
        try? manager.removeItem(at: staging)

        let keyCount: Int
        do throws(RecordError) {
            keyCount = try keys.copyIntoGroup()
        } catch {
            try? keys.removeInGroup()
            return .failed(.keys, error)
        }
        let fileCount: Int
        do {
            fileCount = try copyFiles(from: old, to: staging)
            guard rename(staging.path, new.path) == 0 else { throw RecordError.fileUnavailable }
        } catch {
            try? manager.removeItem(at: staging)
            try? keys.removeInGroup()
            return .failed(.files, error as? RecordError ?? .fileUnavailable)
        }
        // Moved. The old records go only once the rename is on disk: a power
        // loss before then may undo it, and the next run moves them again.
        do {
            try sync(parent)
        } catch {
            leftover(.files, .fileUnavailable)
            return .moved(files: fileCount, keys: keyCount)
        }
        // Renamed aside first, so that a later run can tell an interrupted
        // removal from records written since by a build without the group.
        if manager.fileExists(atPath: old.path) {
            do {
                guard rename(old.path, retired(old).path) == 0 else { throw RecordError.fileUnavailable }
                try sync(old.deletingLastPathComponent())
            } catch {
                leftover(.files, .fileUnavailable)
            }
        }
        removeLeftovers(old, keys: keys, leftover: leftover)
        return .moved(files: fileCount, keys: keyCount)
    }

    /// Where the old directory is put aside to be removed.
    private static func retired(_ old: URL) -> URL {
        old.deletingLastPathComponent().appending(path: old.lastPathComponent + ".moved")
    }

    /// Copies each file of `old` into a new `staging` directory, outside
    /// backups as the records' own directory is, and reads it back. No `old`
    /// directory is no records.
    private static func copyFiles(from old: URL, to staging: URL) throws -> Int {
        let manager = FileManager.default
        try manager.createDirectory(at: staging, withIntermediateDirectories: false)
        var excluded = staging
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try excluded.setResourceValues(values)
        var isDirectory: ObjCBool = false
        guard manager.fileExists(atPath: old.path, isDirectory: &isDirectory) else { return 0 }
        guard isDirectory.boolValue else { throw RecordError.fileUnavailable }
        var count = 0
        // RecordStore writes only files there.
        for name in try manager.contentsOfDirectory(atPath: old.path).sorted() {
            let source = old.appending(path: name)
            guard try source.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true else { continue }
            let content = try Data(contentsOf: source)
            let copy = staging.appending(path: name)
            try content.write(to: copy, options: protection)
            let handle = try FileHandle(forUpdating: copy)
            defer { try? handle.close() }
            try handle.synchronize()
            guard try Data(contentsOf: copy) == content else { throw RecordError.unreadable }
            count += 1
        }
        try sync(staging)
        return count
    }

    /// Removes the old directory put aside and the old keys that have their
    /// copies; what cannot be removed now is tried again by the next run. An
    /// old directory in its own place is kept and reported (nil).
    private static func removeLeftovers(
        _ old: URL, keys: some RecordKeyMove, leftover: (Part, RecordError?) -> Void
    ) {
        let manager = FileManager.default
        if manager.fileExists(atPath: retired(old).path) {
            do { try manager.removeItem(at: retired(old)) } catch { leftover(.files, .fileUnavailable) }
        }
        if manager.fileExists(atPath: old.path) { leftover(.files, nil) }
        do throws(RecordError) { try keys.removeOutsideGroup() } catch { leftover(.keys, error) }
    }

    private static func sync(_ directory: URL) throws {
        let descriptor = open(directory.path, O_RDONLY)
        guard descriptor >= 0 else { throw RecordError.fileUnavailable }
        defer { close(descriptor) }
        #if canImport(Darwin)
        if fcntl(descriptor, F_FULLFSYNC) == 0 { return }
        #endif
        guard fsync(descriptor) == 0 else { throw RecordError.fileUnavailable }
    }
}
