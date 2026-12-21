import Foundation
import Security
import os

/// THROWAWAY spike for #1841 (branch try/spike-ios-share-extension, never
/// merged): can the app and its Share extension share an App Group container
/// and a Keychain item on a free Apple ID install made by plumesign?
///
/// Each side writes its own file and Keychain item, reads them back, and reads
/// the other side's. Nothing here touches the app's real records: the file is
/// under its own folder in the group container and the Keychain item has its
/// own service. Logs and the sheet carry statuses only, with the team id
/// replaced by `<team>`.
///
/// plumesign 2.7.3 renames bundle ids to `<id>.<TEAM>` (the extension's to
/// `<app id>.<TEAM>.<suffix>`), registers each signed App Group `group.X` as
/// `group.X.<TEAM>`, and replaces the 10-character prefix of each signed
/// `keychain-access-groups` entry with the team id. The team id is therefore
/// taken from the bundle id after `baseIdentifier`.
enum ShareSpikeProbe {
    enum Side: String, Sendable {
        case app, share
        var other: Side { self == .app ? .share : .app }
    }

    struct Report: Sendable {
        var lines: [String] = []
        var groupContainer = "FAIL"
        var keychainItem = "FAIL"
        var otherFile = "FAIL"
        var otherKeychain = "FAIL"
    }

    static let log = os.Logger(subsystem: "TachiaiShareSpike", category: "TachiaiShareSpike")

    static let baseIdentifier = "net.fstab.tachiai.sharespike"
    /// As signed in ShareSpikeSigning/*.entitlements.
    static let signedGroup = "group.net.fstab.tachiai.sharespike"
    /// The part after the 10-character team prefix in keychain-access-groups.
    static let keychainGroupSuffix = "net.fstab.tachiai.sharespike"
    static let service = "net.fstab.tachiai.sharespike.probe"
    static let folder = "TachiaiShareSpike"

    /// The team id plumesign appended to the bundle id, if any.
    static func teamIdentifier() -> String? {
        guard let id = Bundle.main.bundleIdentifier, id.hasPrefix(baseIdentifier + ".") else { return nil }
        let next = id.dropFirst(baseIdentifier.count + 1).split(separator: ".").first.map(String.init) ?? ""
        let isTeam = next.count == 10 && next.allSatisfy { ($0.isASCII && $0.isUppercase) || $0.isNumber }
        return isTeam ? next : nil
    }

    /// The prefix xtool puts before the bundle id ("XTL-<team>."), if any.
    /// xtool signs the group as "group." + that prefix + baseIdentifier.
    static func xtoolPrefix() -> String? {
        guard let id = Bundle.main.bundleIdentifier, id.hasPrefix("XTL-"),
              let base = id.range(of: "." + baseIdentifier) else { return nil }
        return String(id[..<base.lowerBound]) + "."
    }

    static func redact(_ text: String, team: String?) -> String {
        guard let team else { return text }
        return text.replacingOccurrences(of: team, with: "<team>")
    }

    static func run(side: Side) -> Report {
        var report = Report()
        let xtool = xtoolPrefix()
        let team = teamIdentifier() ?? xtool.map { String($0.dropFirst(4).dropLast()) }
        func note(_ line: String) {
            let shown = redact(line, team: team)
            report.lines.append(shown)
            log.notice("TachiaiShareSpike \(side.rawValue, privacy: .public): \(shown, privacy: .public)")
        }

        note("start; team suffix in bundle id: \(teamIdentifier() == nil ? "NO" : "YES"); xtool prefix: \(xtool == nil ? "NO" : "YES")")

        // App Group container.
        var groupCandidates: [String] = []
        if let xtool { groupCandidates.append("group.\(xtool)\(baseIdentifier)") }
        if let team = teamIdentifier() { groupCandidates.append("\(signedGroup).\(team)") }
        groupCandidates.append(signedGroup)
        var container: URL?
        var containerGroup: String?
        for group in groupCandidates {
            if let url = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) {
                note("group \(group): container OK")
                container = url
                containerGroup = group
                break
            }
            note("group \(group): container NONE")
        }
        if let container {
            let directory = container.appending(path: folder, directoryHint: .isDirectory)
            let marker = "\(side.rawValue) \(Date().ISO8601Format())"
            do {
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
                let mine = directory.appending(path: "\(side.rawValue).txt")
                try Data(marker.utf8).write(to: mine, options: .atomic)
                let back = try String(contentsOf: mine, encoding: .utf8)
                report.groupContainer = back == marker ? "OK" : "FAIL (mismatch)"
            } catch {
                report.groupContainer = "FAIL (\(type(of: error)) \((error as NSError).code))"
            }
            let theirs = directory.appending(path: "\(side.other.rawValue).txt")
            if !FileManager.default.fileExists(atPath: theirs.path(percentEncoded: false)) {
                report.otherFile = "ABSENT"
            } else if let text = try? String(contentsOf: theirs, encoding: .utf8) {
                report.otherFile = "OK (\(text))"
            } else {
                report.otherFile = "FAIL (unreadable)"
            }
        } else {
            report.groupContainer = "FAIL (no container)"
            report.otherFile = "FAIL (no container)"
        }
        note("group container write/read: \(report.groupContainer)")
        note("\(side.other.rawValue)'s file: \(report.otherFile)")

        // Shared Keychain access group.
        let discovered = defaultAccessGroup()
        let derived = xtool.flatMap { prefix in team.map { "\($0).\(prefix)\(keychainGroupSuffix)" } }
            ?? teamIdentifier().map { "\($0).\(keychainGroupSuffix)" }
        note("keychain default group: \(discovered ?? "UNKNOWN"); derived shared group: \(derived ?? "NONE")")
        let accessGroup = derived ?? discovered.flatMap { $0.hasSuffix("." + keychainGroupSuffix) ? $0 : nil }
        if let accessGroup {
            let marker = "\(side.rawValue) \(Date().ISO8601Format())"
            report.keychainItem = writeAndRead(account: side.rawValue, group: accessGroup, marker: marker)
            report.otherKeychain = read(account: side.other.rawValue, group: accessGroup)
            note("keychain group used: \(accessGroup)")
        } else {
            report.keychainItem = "FAIL (no shared group)"
            report.otherKeychain = "FAIL (no shared group)"
        }
        note("keychain shared item write/read: \(report.keychainItem)")
        note("\(side.other.rawValue)'s keychain item: \(report.otherKeychain)")

        // The App Group as a Keychain access group: iOS adds an app's
        // application groups to its Keychain access groups, and xtool signs
        // keychain-access-groups with each target's own bundle id only.
        if let containerGroup {
            let marker = "\(side.rawValue) \(Date().ISO8601Format())"
            note("keychain via app group write/read: \(writeAndRead(account: side.rawValue, group: containerGroup, marker: marker))")
            note("\(side.other.rawValue)'s keychain item via app group: \(read(account: side.other.rawValue, group: containerGroup))")
        } else {
            note("keychain via app group: FAIL (no container group)")
        }
        note("done")
        return report
    }

    private static func baseQuery(account: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrSynchronizable as String: false,
        ]
    }

    /// The group an item without kSecAttrAccessGroup lands in: the first
    /// keychain-access-groups entry, else the application identifier.
    private static func defaultAccessGroup() -> String? {
        let account = "default-group-probe"
        SecItemDelete(baseQuery(account: account) as CFDictionary)
        var item = baseQuery(account: account)
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        item[kSecValueData as String] = Data("probe".utf8)
        item[kSecReturnAttributes as String] = true
        var result: CFTypeRef?
        let status = SecItemAdd(item as CFDictionary, &result)
        defer { SecItemDelete(baseQuery(account: account) as CFDictionary) }
        guard status == errSecSuccess, let attributes = result as? [String: Any] else {
            return "FAIL(\(status))"
        }
        return attributes[kSecAttrAccessGroup as String] as? String
    }

    private static func writeAndRead(account: String, group: String, marker: String) -> String {
        var query = baseQuery(account: account)
        query[kSecAttrAccessGroup as String] = group
        let deleted = SecItemDelete(query as CFDictionary)
        guard deleted == errSecSuccess || deleted == errSecItemNotFound else { return "FAIL (delete \(deleted))" }
        var item = query
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        item[kSecValueData as String] = Data(marker.utf8)
        let added = SecItemAdd(item as CFDictionary, nil)
        guard added == errSecSuccess else { return "FAIL (add \(added))" }
        switch read(account: account, group: group) {
        case "OK (\(marker))": return "OK"
        case let other: return "FAIL (read back \(other))"
        }
    }

    private static func read(account: String, group: String) -> String {
        var query = baseQuery(account: account)
        query[kSecAttrAccessGroup as String] = group
        query[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return "NOTFOUND" }
        guard status == errSecSuccess, let data = result as? Data else { return "FAIL (\(status))" }
        return "OK (\(String(decoding: data, as: UTF8.self)))"
    }
}
