import CryptoKit
import Foundation
@testable import TachiaiHost

// The Keychain itself needs a signed app, which CI does not build, so a
// dictionary stands in for it here.
final class FakeKeys: RecordKeys, @unchecked Sendable {
    private let lock = NSLock()
    private var keys: [String: SymmetricKey] = [:]
    private var refusal: RecordError?

    func refuse(_ error: RecordError?) { lock.withLock { refusal = error } }

    private func use<T>(_ operation: (inout [String: SymmetricKey]) -> T) throws(RecordError) -> T {
        lock.lock()
        defer { lock.unlock() }
        if let refusal { throw refusal }
        return operation(&keys)
    }

    func find(_ name: String) throws(RecordError) -> SymmetricKey? { try use { $0[name] } }
    func create(_ name: String) throws(RecordError) -> SymmetricKey {
        try use { keys in
            let key = SymmetricKey(size: .bits256)
            keys[name] = key
            return key
        }
    }
    func delete(_ name: String) throws(RecordError) { try use { $0[name] = nil } }
}
