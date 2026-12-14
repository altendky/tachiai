import Foundation
import Observation
import TachiaiCore

/// Whether the viewers so far ended with their routes, which the next one
/// waits for (Android's `PrototypeRecoveryState`). Once that could not be
/// confirmed nothing plays until the app is started again: what did not end may
/// still run.
@MainActor
@Observable
public final class PlaybackRecovery {
    /// "Playback recovery required" is open, or opens once the streams screen
    /// is in front. Ignore closes it; playback stays blocked.
    public private(set) var asking = false
    /// Restart was chosen: the app ends as soon as it can.
    public private(set) var restarting = false
    /// The first one raised stays.
    private var raised: CleanupRecovery?
    /// The viewers whose routes are still stopping.
    private var stopping: Set<Int> = []

    @ObservationIgnored private var viewers = 0
    /// What the viewers so far still save.
    @ObservationIgnored private var saving: Task<Void, Never>?
    @ObservationIgnored private let limitMs: Int64
    @ObservationIgnored private let stepMs: Int64

    /// `stepMs`: how often the time is looked at.
    init(limitMs: Int64 = cleanupRecoveryPolicy().timeoutMs, stepMs: Int64 = 500) {
        self.limitMs = limitMs
        self.stepMs = stepMs
    }

    /// A viewer ended: `playersClosed` if all of its players did, and `routes`
    /// tell whether theirs do. `saving` ends once what it saves is written.
    /// `unconfirmed` is told how the routes' end was not confirmed.
    func ended(
        playersClosed: Bool, routes: [Task<Bool, Never>], saving last: Task<Void, Never>? = nil,
        unconfirmed: @escaping (FailureJournalStage) -> Void = { _ in }
    ) {
        if let last {
            saving = Task { [saving] in
                await saving?.value
                await last.value
            }
        }
        guard playersClosed else { return raise(cleanupRecovery(routeCleanupUnconfirmed: false, playbackCleanupUnconfirmed: true)) }
        guard !routes.isEmpty else { return }
        viewers += 1
        let viewer = viewers
        stopping.insert(viewer)
        let limit = Task { [weak self, limitMs, stepMs] in
            // Time in which iOS suspended the app is at most one step of it:
            // nothing could end meanwhile.
            var waitedMs: Int64 = 0
            while waitedMs < limitMs {
                do { try await Task.sleep(for: .milliseconds(stepMs)) } catch { return }
                waitedMs += stepMs
            }
            if self?.stopped(viewer, confirmed: false) == true { unconfirmed(.routeClearTimeout) }
        }
        Task { [weak self] in
            var confirmed = true
            for route in routes where await !route.value { confirmed = false }
            limit.cancel()
            if self?.stopped(viewer, confirmed: confirmed) == true { unconfirmed(.routeClose) }
        }
    }

    /// Whether this left the routes' end unconfirmed. What comes after the
    /// limit changes nothing.
    private func stopped(_ viewer: Int, confirmed: Bool) -> Bool {
        guard stopping.remove(viewer) != nil, !confirmed else { return false }
        raise(cleanupRecovery(routeCleanupUnconfirmed: true, playbackCleanupUnconfirmed: false))
        return true
    }

    private func raise(_ recovery: CleanupRecovery?) {
        guard raised == nil, let recovery else { return }
        raised = recovery
        asking = !restarting
    }

    /// What holds Watch, and the line that says so.
    var block: PickerPlaybackBlock {
        pickerPlaybackBlock(
            recoveryCode: raised.map { cleanupRecoveryCode(recovery: $0) }, stopping: !stopping.isEmpty, saving: false)
    }

    /// What the dialog says.
    public var explanation: String {
        guard let raised else { return "" }
        return pickerRecoveryClosingBody(
            message: cleanupRecoveryText(recovery: raised), code: cleanupRecoveryCode(recovery: raised)
        ).render()
    }

    /// Recovery options.
    public func ask() { asking = raised != nil && !restarting }

    public func ignore() { asking = false }

    /// Restart; false when it was already chosen.
    public func restart() -> Bool {
        guard raised != nil, !restarting else { return false }
        restarting = true
        asking = false
        return true
    }

    /// Waits for what the viewers save.
    func saved() async { await saving?.value }

    #if DEBUG
    /// For UI tests: as if a route's end was not confirmed.
    public func fail() { ended(playersClosed: true, routes: [Task { false }]) }
    #endif
}
