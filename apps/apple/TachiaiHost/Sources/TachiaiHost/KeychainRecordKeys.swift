import CryptoKit
import Foundation
import Security

/// Record keys as Keychain items of this app: usable from the first unlock
/// after a restart, on this device only, and never synchronized or restored
/// to another device.
public struct KeychainRecordKeys: RecordKeys {
    private let service: String

    public init(service: String = "net.fstab.tachiai.records") {
        self.service = service
    }

    private func query(_ name: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: "\(name).v1",
            kSecAttrSynchronizable as String: false,
        ]
    }

    public func find(_ name: String) throws(RecordError) -> SymmetricKey? {
        var query = query(name)
        query[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let bytes = result as? Data else { throw .keyUnavailable(status: status) }
        return SymmetricKey(data: bytes)
    }

    public func create(_ name: String) throws(RecordError) -> SymmetricKey {
        let key = SymmetricKey(size: .bits256)
        var item = query(name)
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        item[kSecValueData as String] = key.withUnsafeBytes { Data($0) }
        let status = SecItemAdd(item as CFDictionary, nil)
        guard status == errSecSuccess else { throw .keyUnavailable(status: status) }
        return key
    }

    public func delete(_ name: String) throws(RecordError) {
        let status = SecItemDelete(query(name) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw .keyUnavailable(status: status) }
    }
}
