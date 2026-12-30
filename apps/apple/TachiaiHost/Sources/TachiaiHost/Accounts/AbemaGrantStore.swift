import Foundation
import TachiaiCore

/// A grant ABEMA's sign-in page carried, not yet verified: the account it
/// names and when its bearer stops working.
struct AbemaCandidate: Sendable, Redacted {
    let userId: String
    let bearer: String
    let expiresAtMs: Int64
}

/// A saved ABEMA account (the shared model's grant record with an account).
struct AbemaSavedAccount: Sendable, Equatable, Redacted {
    let userId: String
    let bearer: String
    let expiresAtMs: Int64
    let acceptedAtMs: Int64
    /// Each accepted replacement takes the next one.
    let generation: Int64
    /// A TV sign-in's device session (#1989), with which it renews; nil for
    /// an account signed in on ABEMA's page.
    var device: AbemaDeviceSessionValues? = nil

    /// Its public times, for the core's session.
    var times: AbemaAccountGrantTimes { AbemaAccountGrantTimes(acceptedWallMs: acceptedAtMs, expiresWallMs: expiresAtMs) }
}

/// Whether a save may still be made. The sign-in that asked for it closes
/// it when it ends, and the store looks just before it writes.
final class AbemaCommitGate: @unchecked Sendable {
    private let lock = NSLock()
    private var shut = false

    var open: Bool { lock.withLock { !shut } }
    func close() { lock.withLock { shut = true } }
}

/// Why the saved account could not be read or written. It says nothing about
/// its content.
struct AbemaGrantStoreError: Error {}

/// One provider instance's saved ABEMA account: the shared model's grant in
/// its encrypted record (`model-abema-grant-<instance>`, as on Android). Only
/// a sign-in and Forget write it, and both replace a record that cannot be
/// read.
struct AbemaGrantStore: Sendable {
    let instance: String
    let records: RecordStore

    private var record: Record { .abemaGrant(instance) }

    /// The saved account; nil when there is none.
    func read() async throws(AbemaGrantStoreError) -> AbemaSavedAccount? {
        do {
            return try Self.account(try await records.read(record).map { try Self.grant($0, instance) })
        } catch { throw AbemaGrantStoreError() }
    }

    /// Saves `grant`, accepted at `acceptedAtMs`, in place of the record,
    /// with its `device` session (a TV sign-in and its renewals, #1989) or
    /// without one, unless `gate` closed by the time it is written, or (a
    /// renewal) the saved account is no longer `expected`: then nothing is
    /// written and the result is nil. Also returns what it replaced, for
    /// `restore`.
    func replace(
        _ grant: AbemaCandidate, device: AbemaDeviceSessionValues? = nil, acceptedAtMs: Int64, gate: AbemaCommitGate,
        expected: AbemaSavedAccount? = nil
    ) async throws(AbemaGrantStoreError) -> (saved: AbemaSavedAccount, replaced: Data?)? {
        let instance = instance
        do {
            return try await records.update(record, replacing: true) {
                (stored) throws -> (Data?, (saved: AbemaSavedAccount, replaced: Data?)?) in
                guard gate.open else { return (nil, nil) }
                let previous = try? stored.get()
                // A record that cannot be read is replaced by a new one.
                let readable = try? previous.map { try Self.grant($0, instance) }
                if let expected {
                    guard let readable, (try? Self.account(readable)) == expected else { return (nil, nil) }
                }
                let base = try readable ?? abemaGrantEmpty(instance: instance)
                let next =
                    if let device {
                        try abemaGrantReplaceDevice(
                            grant: base, userId: grant.userId, bearer: grant.bearer, deviceId: device.deviceId,
                            cookie: device.cookie, nowMs: acceptedAtMs)
                    } else {
                        try abemaGrantReplace(grant: base, userId: grant.userId, bearer: grant.bearer, nowMs: acceptedAtMs)
                    }
                guard let saved = try Self.account(next) else { throw AbemaGrantStoreError() }
                return (try abemaGrantToStorageBytes(grant: next), (saved: saved, replaced: previous))
            }
        } catch { throw AbemaGrantStoreError() }
    }

    /// Puts back the record `saved` replaced, while the record is still
    /// `saved`; the account it holds then. Nothing else is changed.
    func restore(_ replaced: Data?, over saved: AbemaSavedAccount) async throws(AbemaGrantStoreError) -> AbemaSavedAccount? {
        let instance = instance
        do {
            return try await records.update(record) { (stored) throws -> (Data?, AbemaSavedAccount?) in
                guard let content = try stored.get(), try Self.account(Self.grant(content, instance)) == saved else {
                    return (nil, nil)
                }
                let previous = try replaced ?? abemaGrantToStorageBytes(grant: abemaGrantEmpty(instance: instance))
                return (previous, try Self.account(Self.grant(previous, instance)))
            }
        } catch { throw AbemaGrantStoreError() }
    }

    /// Forget: the record without an account, in place of any record.
    func forget() async throws(AbemaGrantStoreError) {
        let instance = instance
        do {
            _ = try await records.update(record, replacing: true) { (_) throws -> (Data?, Bool) in
                (try abemaGrantToStorageBytes(grant: abemaGrantEmpty(instance: instance)), true)
            }
        } catch { throw AbemaGrantStoreError() }
    }

    /// A deleted instance's record goes with it.
    func delete() async throws(AbemaGrantStoreError) {
        do { try await records.delete(record) } catch { throw AbemaGrantStoreError() }
    }

    private static func grant(_ content: Data, _ instance: String) throws -> AbemaGrantRecord {
        try abemaGrantFromStorageBytes(bytes: content, instance: instance)
    }

    /// The account a record holds; nil for a record without one.
    private static func account(_ grant: AbemaGrantRecord?) throws -> AbemaSavedAccount? {
        guard let grant else { return nil }
        let info = abemaGrantInfo(grant: grant)
        guard info.connected else { return nil }
        guard let userId = revealAbemaUserId(grant: grant), let bearer = revealAbemaBearer(grant: grant),
            let expiresAtMs = info.expiresAtMs, let acceptedAtMs = info.acceptedAtMs, let generation = info.generation
        else { throw AbemaGrantStoreError() }
        var device: AbemaDeviceSessionValues?
        if info.deviceSession {
            guard let deviceId = revealAbemaDeviceId(grant: grant), let cookie = revealAbemaDeviceCookie(grant: grant) else {
                throw AbemaGrantStoreError()
            }
            device = AbemaDeviceSessionValues(deviceId: deviceId, cookie: cookie)
        }
        return AbemaSavedAccount(
            userId: userId, bearer: bearer, expiresAtMs: expiresAtMs, acceptedAtMs: acceptedAtMs, generation: generation,
            device: device)
    }
}
