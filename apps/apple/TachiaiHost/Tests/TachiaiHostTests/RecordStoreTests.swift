import Foundation
@testable import TachiaiHost
import XCTest

final class RecordStoreTests: XCTestCase {
    private let record = Record("test-record", limit: 64)
    private let other = Record("test-other", limit: 64)
    private let keys = FakeKeys()
    private var directory: URL!
    private var store: RecordStore!

    override func setUp() {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            .appendingPathComponent("records")
        store = RecordStore(directory: directory, keys: keys)
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: directory.deletingLastPathComponent())
    }

    private func file(_ record: Record) -> URL { directory.appendingPathComponent("\(record.name).enc") }

    private func assertReadFails(_ expected: RecordError, line: UInt = #line) async {
        do {
            let content = try await store.read(record)
            XCTFail("read \(String(describing: content))", line: line)
        } catch {
            XCTAssertEqual(error, expected, line: line)
        }
    }

    func testNothingStoredIsNoRecord() async throws {
        let content = try await store.read(record)
        XCTAssertNil(content)
    }

    func testARecordIsReadBackByAnotherStore() async throws {
        for content in [Data("first".utf8), Data(), Data(repeating: 7, count: 64)] {
            try await store.write(content, to: record)
            let read = try await RecordStore(directory: directory, keys: keys).read(record)
            XCTAssertEqual(read, content)
        }
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: directory.path), ["test-record.enc"])
    }

    func testTheFileIsEncryptedAndOutsideBackups() async throws {
        let content = Data("recognizable".utf8)
        try await store.write(content, to: record)
        let first = try Data(contentsOf: file(record))
        XCTAssertEqual(first.count, content.count + 29)
        XCTAssertEqual(first.first, 1)
        XCTAssertNil(first.range(of: content))
        try await store.write(content, to: record)
        XCTAssertNotEqual(try Data(contentsOf: file(record)), first, "each write needs its own nonce")
        XCTAssertEqual(try directory.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
    }

    func testAMissingKeyIsAnErrorAndChangesNothing() async throws {
        try await store.write(Data("kept".utf8), to: record)
        let stored = try Data(contentsOf: file(record))
        try keys.delete(record.name)
        await assertReadFails(.keyMissing)
        XCTAssertNil(try keys.find(record.name))
        XCTAssertEqual(try Data(contentsOf: file(record)), stored)
    }

    func testAnUnavailableKeyIsNotAMissingOne() async throws {
        try await store.write(Data("kept".utf8), to: record)
        keys.refuse(.keyUnavailable(status: -25308))
        await assertReadFails(.keyUnavailable(status: -25308))
        do {
            try await store.write(Data("lost".utf8), to: record)
            XCTFail("written without a key")
        } catch {
            XCTAssertEqual(error, .keyUnavailable(status: -25308))
        }
        keys.refuse(nil)
        let content = try await store.read(record)
        XCTAssertEqual(content, Data("kept".utf8))
    }

    func testAnUnreadableFileIsAnErrorAndIsKept() async throws {
        try await store.write(Data("kept".utf8), to: record)
        let stored = try Data(contentsOf: file(record))
        var flipped = stored
        flipped[flipped.count - 1] ^= 1
        var versioned = stored
        versioned[0] = 2
        for damaged in [flipped, versioned, stored.dropLast(), Data(), Data([1]), Data(repeating: 1, count: 94)] {
            try damaged.write(to: file(record))
            await assertReadFails(.unreadable)
            XCTAssertEqual(try Data(contentsOf: file(record)), damaged)
        }
    }

    func testOneRecordsFileCannotStandInForAnother() async throws {
        try await store.write(Data("other".utf8), to: other)
        try await store.write(Data("kept".utf8), to: record)
        try FileManager.default.removeItem(at: file(record))
        try FileManager.default.copyItem(at: file(other), to: file(record))
        await assertReadFails(.unreadable)
    }

    func testContentOverTheLimitIsRefusedAndTheRecordKept() async throws {
        try await store.write(Data("kept".utf8), to: record)
        do {
            try await store.write(Data(repeating: 0, count: 65), to: record)
            XCTFail("over the limit")
        } catch {
            XCTAssertEqual(error, .tooLarge)
        }
        let content = try await store.read(record)
        XCTAssertEqual(content, Data("kept".utf8))
    }

    func testAnInterruptedWriteLeavesTheEarlierRecord() async throws {
        try await store.write(Data("kept".utf8), to: record)
        let temporary = directory.appendingPathComponent("test-record.enc.new")
        try Data("partial".utf8).write(to: temporary)
        let kept = try await store.read(record)
        XCTAssertEqual(kept, Data("kept".utf8))
        try await store.write(Data("next".utf8), to: record)
        let next = try await store.read(record)
        XCTAssertEqual(next, Data("next".utf8))
        XCTAssertFalse(FileManager.default.fileExists(atPath: temporary.path))
    }

    func testAnUnwritableDirectoryIsAnError() async throws {
        try FileManager.default.createDirectory(at: directory.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data().write(to: directory)
        do {
            try await store.write(Data("lost".utf8), to: record)
            XCTFail("written into a file")
        } catch {
            XCTAssertEqual(error, .fileUnavailable)
        }
    }

    func testDeletingRemovesTheRecordAndItsKey() async throws {
        try await store.write(Data("gone".utf8), to: record)
        try await store.write(Data("kept".utf8), to: other)
        try await store.delete(record)
        let content = try await store.read(record)
        XCTAssertNil(content)
        XCTAssertNil(try keys.find(record.name))
        let kept = try await store.read(other)
        XCTAssertEqual(kept, Data("kept".utf8))
        // Deleting what is not there is not an error.
        try await store.delete(record)
    }

    func testARecordWhoseKeyIsGoneIsNotWrittenOver() async throws {
        try await store.write(Data("kept".utf8), to: .textSettings)
        try keys.delete("model-text-settings")
        do {
            try await store.write(Data("new".utf8), to: .textSettings)
            XCTFail("The record was written over")
        } catch { XCTAssertEqual(error, .keyMissing) }

        // Only a change that may replace it writes another, and is told why.
        let reason: RecordError? = try await store.update(.textSettings, replacing: true) { stored in
            if case .failure(let error) = stored { return (Data("new".utf8), error) }
            return (nil, nil)
        }
        XCTAssertEqual(reason, .keyMissing)
        let content = try await store.read(.textSettings)
        XCTAssertEqual(content, Data("new".utf8))
    }

    func testAnUpdateThatGivesNothingWritesNothing() async throws {
        let count = try await store.update(.textSettings) { (nil, try $0.get()?.count ?? 0) }
        XCTAssertEqual(count, 0)
        let content = try await store.read(.textSettings)
        XCTAssertNil(content)
    }

    /// Another process's change, such as the Share extension's (#1841),
    /// holds the lock beside the directory; a change here waits for it.
    func testAChangeWaitsForAnotherProcessToFinishItsChange() async throws {
        let parent = directory.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: parent, withIntermediateDirectories: true)
        let held = open(parent.appendingPathComponent("records.lock").path, O_RDWR | O_CREAT, 0o600)
        XCTAssertGreaterThanOrEqual(held, 0)
        XCTAssertEqual(flock(held, LOCK_EX), 0)
        let (store, record) = (store!, record)
        let writing = Task { try await store.write(Data("after".utf8), to: record) }
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertFalse(FileManager.default.fileExists(atPath: file(record).path))
        close(held)
        try await writing.value
        let content = try await store.read(record)
        XCTAssertEqual(content, Data("after".utf8))
    }

    /// The app's and its Share extension's updates of one record each build
    /// on the other's, and their first key is made once.
    func testUpdatesFromTwoProcessesLoseNothing() async throws {
        let stores = [store!, RecordStore(directory: directory, keys: keys)]
        let record = record
        try await withThrowingTaskGroup(of: Void.self) { group in
            for store in stores {
                group.addTask {
                    for _ in 0..<50 {
                        try await store.update(record) { stored in
                            let count = try stored.get().flatMap { Int(String(decoding: $0, as: UTF8.self)) } ?? 0
                            return (Data(String(count + 1).utf8), ())
                        }
                    }
                }
            }
            try await group.waitForAll()
        }
        let content = try await store.read(record)
        XCTAssertEqual(content.map { String(decoding: $0, as: UTF8.self) }, "100")
    }

    func testTheClearingMarkOutlivesTheApp() async throws {
        try await store.setClearing(.textSettings, true)
        let next = RecordStore(directory: directory, keys: keys)
        var clearing = await next.clearing(.textSettings)
        XCTAssertTrue(clearing)
        try await next.setClearing(.textSettings, false)
        try await next.setClearing(.textSettings, false)
        clearing = await next.clearing(.textSettings)
        XCTAssertFalse(clearing)
        clearing = await RecordStore(directory: directory, keys: keys).clearing(.textSettings)
        XCTAssertFalse(clearing)
    }
}
