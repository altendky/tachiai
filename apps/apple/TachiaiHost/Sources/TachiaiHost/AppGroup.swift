import Foundation

/// The App Group the iPhone app shares with its extensions (#1841), under the
/// name the signing that installed it gave the group. CI's device build signs
/// `group.net.fstab.tachiai.ios` (`Phone.entitlements`); a tool that re-signs
/// the app with another Apple ID renames the bundle and the group alike, so
/// the name is found from the running bundle's identifier:
/// - xtool puts `XTL-<id>.` before both (`XTL-<id>.net.fstab.tachiai.ios`,
///   `group.XTL-<id>.net.fstab.tachiai.ios`);
/// - plumesign put its team identifier after both
///   (`net.fstab.tachiai.ios.<TEAM>`, `group.net.fstab.tachiai.ios.<TEAM>`);
/// - a signing that keeps the identifiers keeps the signed name.
/// An extension's identifier continues the app's, so it finds the same group.
/// A signing without the group gives the app none.
public struct AppGroup: Sendable {
    public let identifier: String
    /// The group's shared container.
    public let container: URL

    /// The group as signed, and the bundle identifier it is named from.
    static let signed = "group.net.fstab.tachiai.ios"
    static let base = "net.fstab.tachiai.ios"

    /// The running app's group, or nil when its signing has none.
    public static let app: AppGroup? = find(bundle: Bundle.main.bundleIdentifier) {
        FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: $0)
    }

    /// The first of `bundle`'s candidate groups that has a container.
    static func find(bundle: String?, container: (String) -> URL?) -> AppGroup? {
        for identifier in candidates(bundle: bundle) {
            if let url = container(identifier) { return AppGroup(identifier: identifier, container: url) }
        }
        return nil
    }

    /// The names the group may have under the signing of `bundle`, the
    /// renamed one first.
    static func candidates(bundle: String?) -> [String] {
        var names: [String] = []
        if let bundle {
            let parts = bundle.split(separator: ".", maxSplits: 1).map(String.init)
            if parts.count == 2, parts[0].hasPrefix("XTL-"), parts[0].count > 4, isBase(parts[1]) {
                names.append("group.\(parts[0]).\(signed.dropFirst("group.".count))")
            }
            if isBase(bundle), bundle != base,
               let team = bundle.dropFirst(base.count + 1).split(separator: ".").first,
               team.count == 10, team.allSatisfy({ $0.isASCII && ($0.isUppercase || $0.isNumber) }) {
                names.append("\(signed).\(team)")
            }
        }
        names.append(signed)
        return names
    }

    /// The app's own identifier or one of its extensions'.
    private static func isBase(_ identifier: String) -> Bool {
        identifier == base || identifier.hasPrefix(base + ".")
    }
}
