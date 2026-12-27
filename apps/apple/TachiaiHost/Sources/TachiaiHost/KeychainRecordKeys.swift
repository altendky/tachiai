import CryptoKit
import Foundation
import Security

/// Record keys as Keychain items of this app: usable from the first unlock
/// after a restart, on this device only, and never synchronized or restored
/// to another device.
public struct KeychainRecordKeys: RecordKeys {
    public static let defaultService = "net.fstab.tachiai.records"

    private let service: String
    /// The access group the keys are in, such as the app's App Group, which
    /// its extensions share (#1841); nil: the app's default group, where a
    /// read also finds the keys of its other groups.
    private let accessGroup: String?

    public init(service: String = Self.defaultService, accessGroup: String? = nil) {
        self.service = service
        self.accessGroup = accessGroup
    }

    private func query(_ name: String) -> [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: "\(name).v1",
            kSecAttrSynchronizable as String: false,
        ]
        if let accessGroup { query[kSecAttrAccessGroup as String] = accessGroup }
        return query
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

/// Moves the app's record keys into an access group (#1841): the App Group's,
/// which xtool's signing leaves the app and its extensions alike, where it
/// gives each target a Keychain group of its own.
struct KeychainRecordKeyMove: RecordKeyMove {
    let service: String
    let group: String

    init(service: String = KeychainRecordKeys.defaultService, group: String) {
        self.service = service
        self.group = group
    }

    private var base: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrSynchronizable as String: false,
        ]
    }

    func copyIntoGroup() throws(RecordError) -> Int {
        try removeInGroup()
        let accounts = try Set(items().filter { $0.group != group }.map { $0.account })
        for account in accounts.sorted() {
            // As the app's store finds it, now that the group holds none.
            var stored = base
            stored[kSecAttrAccount as String] = account
            stored[kSecReturnData as String] = true
            let key = try data(stored)
            var item = base
            item[kSecAttrAccount as String] = account
            item[kSecAttrAccessGroup as String] = group
            item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            item[kSecValueData as String] = key
            let status = SecItemAdd(item as CFDictionary, nil)
            guard status == errSecSuccess else { throw .keyUnavailable(status: status) }
            var copied = base
            copied[kSecAttrAccount as String] = account
            copied[kSecAttrAccessGroup as String] = group
            copied[kSecReturnData as String] = true
            guard try data(copied) == key else { throw .unreadable }
        }
        return accounts.count
    }

    func removeInGroup() throws(RecordError) {
        var query = base
        query[kSecAttrAccessGroup as String] = group
        try delete(query)
    }

    func removeOutsideGroup() throws(RecordError) {
        for item in try items() where item.group != group {
            var query = base
            query[kSecAttrAccount as String] = item.account
            query[kSecAttrAccessGroup as String] = item.group
            var copy = query
            copy[kSecAttrAccessGroup as String] = group
            var key = query
            key[kSecReturnData as String] = true
            copy[kSecReturnData as String] = true
            guard let copied = try? data(copy), try data(key) == copied else { continue }
            try delete(query)
        }
    }

    /// Each of the service's items in every access group of the app.
    private func items() throws(RecordError) -> [(account: String, group: String)] {
        var query = base
        query[kSecMatchLimit as String] = kSecMatchLimitAll
        query[kSecReturnAttributes as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return [] }
        guard status == errSecSuccess, let found = result as? [[String: Any]] else {
            throw .keyUnavailable(status: status)
        }
        var items: [(account: String, group: String)] = []
        for attributes in found {
            guard let account = attributes[kSecAttrAccount as String] as? String,
                  let group = attributes[kSecAttrAccessGroup as String] as? String
            else { throw .unreadable }
            items.append((account, group))
        }
        return items
    }

    private func data(_ query: [String: Any]) throws(RecordError) -> Data {
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess, let bytes = result as? Data else { throw .keyUnavailable(status: status) }
        return bytes
    }

    private func delete(_ query: [String: Any]) throws(RecordError) {
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw .keyUnavailable(status: status) }
    }
}
