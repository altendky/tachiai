import Foundation
@testable import TachiaiHost
import XCTest

/// The Keychain needs a signed app, which CI does not build, so dictionaries
/// stand in for the keys outside and inside the group.
private final class FakeKeyMove: RecordKeyMove {
    var outside: [String: Data] = [:]
    var inside: [String: Data] = [:]
    var refuseCopy: RecordError?
    var refuseRemoveOutside: RecordError?

    func copyIntoGroup() throws(RecordError) -> Int {
        inside = [:]
        if let refuseCopy {
            // Partway, as a failure after the first copy.
            inside = outside.first.map { [$0.key: $0.value] } ?? [:]
            throw refuseCopy
        }
        inside = outside
        return outside.count
    }

    func removeInGroup() throws(RecordError) { inside = [:] }

    func removeOutsideGroup() throws(RecordError) {
        if let refuseRemoveOutside { throw refuseRemoveOutside }
        outside = outside.filter { inside[$0.key] != $0.value }
    }
}

final class RecordMoveTests: XCTestCase {
    private let record = Record("test-record", limit: 64)
    private let other = Record("test-other", limit: 64)
    private let keys = FakeKeys()
    private let move = FakeKeyMove()
    private var root: URL!
    private var old: URL { root.appending(path: "own/records") }
    private var new: URL { root.appending(path: "group/records") }
    private var staging: URL { root.appending(path: "group/records.moving") }
    private var retired: URL { root.appending(path: "own/records.moved") }
    private var leftovers: [RecordMove.Part] = []
    private var kept: [RecordMove.Part] = []

    override func setUp() {
        root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        move.outside = ["test-record.v1": Data("key one".utf8), "test-other.v1": Data("key two".utf8)]
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: root)
    }

    private func run() -> RecordMove.Outcome {
        RecordMove.run(from: old, to: new, keys: move) { part, error in
            if error == nil { kept.append(part) } else { leftovers.append(part) }
        }
    }

    private func exists(_ url: URL) -> Bool { FileManager.default.fileExists(atPath: url.path) }

    private func files(_ directory: URL) throws -> [String: Data] {
        var files: [String: Data] = [:]
        for name in try FileManager.default.contentsOfDirectory(atPath: directory.path) {
            files[name] = try Data(contentsOf: directory.appending(path: name))
        }
        return files
    }

    func testTheRecordsMoveOnceAndReadAsBefore() async throws {
        let store = RecordStore(directory: old, keys: keys)
        try await store.write(Data("first".utf8), to: record)
        try await store.write(Data("second".utf8), to: other)
        let stored = try files(old)
        let keysBefore = move.outside

        XCTAssertEqual(run(), .moved(files: 2, keys: 2))
        XCTAssertEqual(try files(new), stored)
        XCTAssertEqual(move.inside, keysBefore)
        XCTAssertEqual(move.outside, [:])
        XCTAssertFalse(exists(old))
        XCTAssertFalse(exists(retired))
        XCTAssertFalse(exists(staging))
        XCTAssertEqual(try new.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
        XCTAssertEqual(leftovers, [])
        // A record's file is bound to its name, not its place.
        let moved = RecordStore(directory: new, keys: keys)
        let first = try await moved.read(record)
        let second = try await moved.read(other)
        XCTAssertEqual(first, Data("first".utf8))
        XCTAssertEqual(second, Data("second".utf8))

        XCTAssertEqual(run(), .alreadyMoved)
        XCTAssertEqual(try files(new), stored)
        XCTAssertEqual(move.inside, keysBefore)
    }

    func testNothingStoredMovesNothing() throws {
        move.outside = [:]
        XCTAssertEqual(run(), .moved(files: 0, keys: 0))
        XCTAssertEqual(try files(new), [:])
        XCTAssertEqual(run(), .alreadyMoved)
    }

    func testAKeyThatCannotBeCopiedKeepsTheOldPlace() throws {
        try FileManager.default.createDirectory(at: old, withIntermediateDirectories: true)
        try Data("stored".utf8).write(to: old.appending(path: "test-record.enc"))
        let keysBefore = move.outside
        move.refuseCopy = .keyUnavailable(status: -25308)

        XCTAssertEqual(run(), .failed(.keys, .keyUnavailable(status: -25308)))
        XCTAssertFalse(exists(new))
        XCTAssertFalse(exists(staging))
        XCTAssertEqual(try files(old), ["test-record.enc": Data("stored".utf8)])
        XCTAssertEqual(move.outside, keysBefore)
        XCTAssertEqual(move.inside, [:], "the copies are removed")

        move.refuseCopy = nil
        XCTAssertEqual(run(), .moved(files: 1, keys: 2))
        XCTAssertEqual(try files(new), ["test-record.enc": Data("stored".utf8)])
    }

    func testFilesThatCannotBeCopiedKeepTheOldPlace() throws {
        // A file where the directory should be cannot be listed.
        try FileManager.default.createDirectory(at: old.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("not a directory".utf8).write(to: old)
        let keysBefore = move.outside

        XCTAssertEqual(run(), .failed(.files, .fileUnavailable))
        XCTAssertFalse(exists(new))
        XCTAssertFalse(exists(staging))
        XCTAssertEqual(try Data(contentsOf: old), Data("not a directory".utf8))
        XCTAssertEqual(move.outside, keysBefore)
        XCTAssertEqual(move.inside, [:], "the copies are removed")
    }

    func testAnInterruptedMoveIsMadeAgain() throws {
        try FileManager.default.createDirectory(at: old, withIntermediateDirectories: true)
        try Data("stored".utf8).write(to: old.appending(path: "test-record.enc"))
        try FileManager.default.createDirectory(at: staging, withIntermediateDirectories: true)
        try Data("partial".utf8).write(to: staging.appending(path: "test-record.enc"))
        try Data("stale".utf8).write(to: staging.appending(path: "test-gone.enc"))
        move.inside = ["test-gone.v1": Data("stale key".utf8)]

        XCTAssertEqual(run(), .moved(files: 1, keys: 2))
        XCTAssertEqual(try files(new), ["test-record.enc": Data("stored".utf8)])
        XCTAssertEqual(move.inside.keys.sorted(), ["test-other.v1", "test-record.v1"])
        XCTAssertFalse(exists(staging))
    }

    func testWhatCouldNotBeRemovedIsRemovedByALaterRun() throws {
        try FileManager.default.createDirectory(at: old, withIntermediateDirectories: true)
        try Data("stored".utf8).write(to: old.appending(path: "test-record.enc"))
        move.refuseRemoveOutside = .keyUnavailable(status: -25308)

        XCTAssertEqual(run(), .moved(files: 1, keys: 2))
        XCTAssertEqual(leftovers, [.keys])
        XCTAssertEqual(move.outside.count, 2)
        XCTAssertFalse(exists(old))

        move.refuseRemoveOutside = nil
        XCTAssertEqual(run(), .alreadyMoved)
        XCTAssertEqual(move.outside, [:])
        XCTAssertEqual(move.inside.count, 2)
        XCTAssertEqual(leftovers, [.keys])
    }

    func testRecordsWrittenAfterTheMoveWithoutTheGroupAreKept() throws {
        XCTAssertEqual(run(), .moved(files: 0, keys: 2))
        // As a build without the group writes them after the move.
        try FileManager.default.createDirectory(at: old, withIntermediateDirectories: true)
        try Data("newer".utf8).write(to: old.appending(path: "test-record.enc"))
        move.outside = ["test-record.v1": Data("newer key".utf8)]

        XCTAssertEqual(run(), .alreadyMoved)
        XCTAssertEqual(try files(old), ["test-record.enc": Data("newer".utf8)])
        XCTAssertEqual(move.outside, ["test-record.v1": Data("newer key".utf8)])
        XCTAssertEqual(kept, [.files])
        XCTAssertEqual(leftovers, [])
    }

    func testAnOldDirectoryPutAsideIsRemovedByALaterRun() throws {
        XCTAssertEqual(run(), .moved(files: 0, keys: 2))
        try FileManager.default.createDirectory(at: retired, withIntermediateDirectories: true)
        try Data("stored".utf8).write(to: retired.appending(path: "test-record.enc"))

        XCTAssertEqual(run(), .alreadyMoved)
        XCTAssertFalse(exists(retired))
        XCTAssertEqual(kept, [])
    }

    /// The Share extension takes the records only from the group, and only
    /// once the app has moved them there; before that it creates nothing.
    func testTheShareExtensionFindsTheRecordsOnlyOnceMoved() throws {
        XCTAssertNil(RecordLocation.share(group: nil))
        let container = root.appending(path: "container")
        let group = AppGroup(identifier: "group.test", container: container)
        XCTAssertNil(RecordLocation.share(group: group))
        XCTAssertFalse(exists(container))

        let moved = container.appending(path: "Library/Application Support/records")
        try FileManager.default.createDirectory(at: moved, withIntermediateDirectories: true)
        XCTAssertEqual(RecordLocation.share(group: group)?.directory.path, moved.path)
    }
}
