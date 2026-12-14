#if DEBUG
import Foundation
import TachiaiCore

/// For the iPhone's Debug builds (#1710): says in the device's log which
/// servers an ABEMA episode's keys come from and which of its playlists' tags
/// the app does not use. The core gives bare host names and tag names only,
/// and nothing else of a playlist is written. A Release build has none of this
/// (`scripts/tests/ios-release-isolation.test.py`).
final class AbemaPlaylistNotes: @unchecked Sendable {
    private let log: @Sendable (String) -> Void
    private let lock = NSLock()
    /// An episode has the same playlist in every quality.
    private var written: Set<String> = []

    init(log: @escaping @Sendable (String) -> Void = AbemaLog.write) { self.log = log }

    @Sendable func read(_ address: URL, _ playlist: String) {
        let keys = hlsKeyHosts(text: playlist, address: address.absoluteString)
        for host in keys.hosts { note("KEY_HOST", host) }
        if keys.unnamed { note("KEY_HOST_UNNAMED") }
        let tags = hlsUnusedTags(text: playlist, keys: .aes128)
        for tag in tags.leftOut { note("TAG_LEFT_OUT", tag) }
        for tag in tags.refused { note("TAG_REFUSED", tag) }
    }

    private func note(_ event: String, _ name: String? = nil) {
        let line = diagnosticEventLine(tag: .abemaPlayback, event: event, fields: []) + (name.map { " \($0)" } ?? "")
        if lock.withLock({ written.insert(line).inserted }) { log(line) }
    }
}
#endif
