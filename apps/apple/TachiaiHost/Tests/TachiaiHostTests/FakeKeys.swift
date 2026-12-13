import CryptoKit
import Foundation
@testable import TachiaiHost

// The Keychain itself needs a signed app, which CI does not build, so a
// dictionary stands in for it here.
final class FakeKeys: RecordKeys, @unchecked Sendable {
    private let lock = NSLock()
    private var keys: [String: SymmetricKey] = [:]
    private var refusal: RecordError?
    private var holding: Int?
    private var held = false
    private let released = DispatchSemaphore(value: 0)

    /// Holds one reading of a key, with the record store, until `release`:
    /// the one after `skipping` more.
    func hold(skipping: Int = 0) { lock.withLock { holding = skipping } }
    var holds: Bool { lock.withLock { held } }
    func release() {
        lock.withLock { held = false }
        released.signal()
    }
    private func waitIfHeld() {
        let waits = lock.withLock {
            guard let left = holding else { return false }
            holding = left == 0 ? nil : left - 1
            if left == 0 { held = true }
            return left == 0
        }
        if waits { released.wait() }
    }

    func refuse(_ error: RecordError?) { lock.withLock { refusal = error } }

    private func use<T>(_ operation: (inout [String: SymmetricKey]) -> T) throws(RecordError) -> T {
        lock.lock()
        defer { lock.unlock() }
        if let refusal { throw refusal }
        return operation(&keys)
    }

    func find(_ name: String) throws(RecordError) -> SymmetricKey? {
        waitIfHeld()
        return try use { $0[name] }
    }
    func create(_ name: String) throws(RecordError) -> SymmetricKey {
        try use { keys in
            let key = SymmetricKey(size: .bits256)
            keys[name] = key
            return key
        }
    }
    func delete(_ name: String) throws(RecordError) { try use { $0[name] = nil } }
}
