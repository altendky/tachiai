package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.PairOffsetCommand as CoreCommand
import net.fstab.tachiai.core.PairOffsetCommandOrigin as CoreOrigin
import net.fstab.tachiai.core.PairOffsetMessage
import net.fstab.tachiai.core.PairOffsetSessionEvent as Event
import net.fstab.tachiai.core.PairOffsetSessionOutcome
import net.fstab.tachiai.core.pairOffsetRequestedDeltaMs
import net.fstab.tachiai.core.pairOffsetSessionApply
import net.fstab.tachiai.core.pairOffsetSessionIsCurrent
import net.fstab.tachiai.core.pairOffsetSessionStart
import net.fstab.tachiai.core.pairOffsetSessionView
import net.fstab.tachiai.platform.media.NativeSeekOutcome
import net.fstab.tachiai.platform.media.NativeTimelineEvidence
import net.fstab.tachiai.platform.media.core

internal enum class PairOffsetCommandOrigin { STARTUP, MANUAL, TOGGLE, RECOVERY }
internal data class PairOffsetCommand internal constructor(val id: Long, val origin: PairOffsetCommandOrigin,
    val pairToken: Any, val deltaMs: Long, val targetEnabled: Boolean, val targetOffsetMs: Long?,
    val beforeSettlementRevision: Long, val correspondence: PairOffsetCorrespondence? = null,
    val timelineRestore: Boolean = false, val fallbackOffsetMs: Long? = targetOffsetMs) {
    // What dispatching it adds to the requested total ("Requested A relative
    // to B"); a recovery adds nothing (the shared core's rule).
    val requestedDeltaMs: Long get() = pairOffsetRequestedDeltaMs(CoreOrigin.valueOf(origin.name), deltaMs)
}
internal data class PairOffsetSaveRequest(val id: Long, val preference: PairOffsetPreference)
internal data class PairOffsetSessionState(val preference: PairOffsetPreference?, val appliedOffsetMs: Long?,
    val busy: Boolean, val available: Boolean, val saving: Boolean, val saved: Boolean, val message: String?,
    val enabledApplied: Boolean = false)

// One viewer's intended correction relative to its first prepared pair. Native
// requested-delta history and provider epochs never become persisted authority.
// The owner serializes calls on its presentation thread and storage writes on
// its worker. A save request contains an immutable, already-settled preference.
// The rules are the shared core's (#991): pair tokens and commands cross as
// ids, and the host's own reasons as handles to their text.
internal class PairOffsetSession(initialPreference: PairOffsetPreference?) {
    private var core = pairOffsetSessionStart(initialPreference?.core())
    // The bound pair's token and its id; other tokens get FOREIGN.
    private var pairToken: Any? = null
    private var pairId = FOREIGN
    private var nextPairId = 0L
    // The current command as returned to the owner, and its core instance.
    private var command: PairOffsetCommand? = null
    private var commandInstance = FOREIGN
    private val hostReasons = HashMap<Long, String>()
    private var nextReason = 0L

    val pendingSave: PairOffsetSaveRequest?
        get() = core.pendingSave?.let { PairOffsetSaveRequest(it.id, it.preference.native()) }
    val state: PairOffsetSessionState get() = pairOffsetSessionView(core).let { view ->
        PairOffsetSessionState(view.preference?.native(), view.appliedOffsetMs, view.busy, view.available, view.saving,
            view.saved, view.message?.let(::messageText), view.enabledApplied)
    }

    // Whether a pair has been bound in this session.
    val bound get() = core.boundOnce

    private fun idOf(token: Any): Long = if (pairToken != null && token === pairToken) pairId else FOREIGN
    private fun instanceOf(value: PairOffsetCommand): Long = if (value === command) commandInstance else FOREIGN

    private fun apply(event: Event): PairOffsetSessionOutcome {
        val update = pairOffsetSessionApply(core, listOf(event))
        core = update.state
        if (core.pair == null) { pairToken = null; pairId = FOREIGN }
        val current = (core.message as? PairOffsetMessage.HostReason)?.id
        hostReasons.keys.retainAll { it == current }
        return update.outcomes.single()
    }

    private fun planned(event: Event): PairOffsetCommand? {
        val planned = (apply(event) as PairOffsetSessionOutcome.Planned).command ?: return null
        return planned.native(checkNotNull(pairToken)).also { command = it; commandInstance = planned.instance }
    }

    private fun CoreCommand.native(token: Any) = PairOffsetCommand(id, PairOffsetCommandOrigin.valueOf(origin.name), token,
        deltaMs, targetEnabled, targetOffsetMs, beforeSettlementRevision, correspondence?.native(), timelineRestore,
        fallbackOffsetMs)

    // A host reason: its default stays a core message; other text is kept here.
    private fun reason(text: String, default: PairOffsetMessage): PairOffsetMessage {
        if (text == messageText(default)) return default
        val id = ++nextReason
        hostReasons[id] = text
        return PairOffsetMessage.HostReason(id)
    }

    private fun messageText(message: PairOffsetMessage): String =
        pairOffsetMessageText(message) { hostReasons[it] ?: "" }

    // The first binding's applied offset is normally zero. A pair resumed from
    // remembered replay positions starts at its resumed displacement instead
    // (#655 part 2); null when that is unknown.
    fun bind(token: Any, initialAppliedMs: Long? = 0L) {
        val id = if (pairToken != null && token === pairToken) pairId else ++nextPairId
        apply(Event.Bind(id, initialAppliedMs))
        pairToken = token
        pairId = id
    }

    fun invalidate(token: Any, reason: String = "Offset baseline is unavailable; saved preference retained.") {
        apply(Event.Invalidate(idOf(token), reason(reason, PairOffsetMessage.BaselineUnavailable)))
    }

    fun unbind(reason: String = "Offset baseline changed; saved preference retained.") {
        apply(Event.Unbind(reason(reason, PairOffsetMessage.BaselineChanged)))
    }

    fun isCurrent(value: PairOffsetCommand): Boolean =
        value === command && pairOffsetSessionIsCurrent(core, commandInstance)

    // Follow an overlapping continuity chain in memory. The event timestamps
    // stay fixed; missing or conflicting evidence never upgrades the witness.
    // This lets a later retry compare against the last observed live window,
    // rather than requiring the original marked segment to remain in the DVR.
    fun observeTimelines(token: Any, a: NativeTimelineEvidence?, b: NativeTimelineEvidence?): PairOffsetCorrespondence? =
        (apply(Event.ObserveTimelines(idOf(token), a?.core(), b?.core())) as PairOffsetSessionOutcome.Timelines)
            .correspondence?.native()

    // The session still owns the configured slots while one member is absent.
    // Keep the surviving witness current without granting a stale pair token
    // authority or treating the missing side as continuity evidence.
    fun observeUnboundTimelines(a: NativeTimelineEvidence?, b: NativeTimelineEvidence?): PairOffsetCorrespondence? =
        (apply(Event.ObserveUnboundTimelines(a?.core(), b?.core())) as PairOffsetSessionOutcome.Timelines)
            .correspondence?.native()

    fun skipStartup() { apply(Event.SkipStartup) }

    fun cancelPending(token: Any, reason: String = "Offset adjustment canceled; saved preference retained.") {
        apply(Event.CancelPending(idOf(token), reason(reason, PairOffsetMessage.AdjustmentCanceled)))
    }

    // #618: a building delay ended before it was applied. A restored feed is
    // back in its previous relationship, so the applied offset is unchanged;
    // otherwise its baseline is unknown. The saved preference never changes.
    fun delayBuildEnded(token: Any, restored: Boolean, reason: String) {
        apply(Event.DelayBuildEnded(idOf(token), restored, reason(reason, PairOffsetMessage.AdjustmentCanceled)))
    }

    // #618: a saved-offset restore that has to build delay can't while a feed
    // is still paused at startup. It is not attempted yet: the owner plans it
    // again once both feeds play.
    fun deferRestore(value: PairOffsetCommand) { apply(Event.DeferRestore(instanceOf(value))) }

    // #618: a Timing step while a delay builds adjusts the build (user,
    // 2026-11-25), so the pending command now requests that much more or
    // less. It becomes a manual change, saved once the build is applied.
    fun adjustPending(token: Any, extraDeltaMs: Long): Boolean =
        (apply(Event.AdjustPending(idOf(token), extraDeltaMs)) as PairOffsetSessionOutcome.Adjusted).accepted

    fun planStartup(token: Any, beforeRevision: Long, timelineCorrectionMs: Long? = null): PairOffsetCommand? =
        planned(Event.PlanStartup(idOf(token), beforeRevision, timelineCorrectionMs))

    // Prefer verified timestamps, then the last playing relationship, then the
    // saved seconds estimate. A replacement still destroys the reversible
    // scalar baseline; an estimate never becomes a new saved measurement.
    fun planRestart(token: Any, beforeRevision: Long, timelineCorrectionMs: Long?,
        fallbackCorrectionMs: Long? = null): PairOffsetCommand? =
        planned(Event.PlanRestart(idOf(token), beforeRevision, timelineCorrectionMs, fallbackCorrectionMs))

    // Restores the applied relationship after a feed moved on its own. Only an
    // already settled, enabled offset with nothing pending can be recovered;
    // the saved preference and its correspondence never change.
    fun planRecovery(token: Any, beforeRevision: Long, deltaMs: Long): PairOffsetCommand? =
        planned(Event.PlanRecovery(idOf(token), beforeRevision, deltaMs))

    fun planManual(token: Any, deltaMs: Long, beforeRevision: Long,
        markedCorrespondence: PairOffsetCorrespondence? = null): PairOffsetCommand? =
        planned(Event.PlanManual(idOf(token), deltaMs, beforeRevision, markedCorrespondence?.core()))

    fun planToggle(token: Any, enabled: Boolean, beforeRevision: Long, timelineCorrectionMs: Long? = null): PairOffsetCommand? =
        planned(Event.PlanToggle(idOf(token), enabled, beforeRevision, timelineCorrectionMs))

    fun dispatched(value: PairOffsetCommand, outcome: NativeSeekOutcome, movementUncertain: Boolean = false) {
        apply(Event.Dispatched(instanceOf(value), outcome.core(), movementUncertain))
    }

    fun observe(token: Any, settlementRevision: Long, settlementDeltaMs: Long, busy: Boolean) {
        apply(Event.Observe(idOf(token), settlementRevision, settlementDeltaMs, busy))
    }

    fun cancel(value: PairOffsetCommand, reason: String = "Offset adjustment canceled; saved preference retained.") {
        apply(Event.Cancel(instanceOf(value), reason(reason, PairOffsetMessage.AdjustmentCanceled)))
    }

    fun saveCompleted(id: Long, success: Boolean) { apply(Event.SaveCompleted(id, success)) }

    private companion object {
        // Never a bound pair's id or a command's instance.
        const val FOREIGN = -1L
    }
}

// The session's status line in English; `hostReason` gives a host's own text.
internal fun pairOffsetMessageText(message: PairOffsetMessage, hostReason: (Long) -> String): String = when (message) {
    is PairOffsetMessage.BaselineChanged -> "Offset baseline changed; saved preference retained."
    is PairOffsetMessage.BaselineUnavailable -> "Offset baseline is unavailable; saved preference retained."
    is PairOffsetMessage.AdjustmentCanceled -> "Offset adjustment canceled; saved preference retained."
    is PairOffsetMessage.RestoreDeferred -> "The saved offset will be restored once both feeds play."
    is PairOffsetMessage.OutOfRange -> "Offset exceeds the supported range."
    is PairOffsetMessage.MarkedOutOfRange -> "Marked timestamp adjustment exceeds the supported range."
    is PairOffsetMessage.WaitForAdjustment -> "Wait for the current playback adjustment; its result is unconfirmed."
    is PairOffsetMessage.WaitForSave -> "Wait for the pair offset to finish saving."
    is PairOffsetMessage.KeptAtResumedPositions ->
        "Saved offset kept at the resumed positions; alignment remains an estimate."
    is PairOffsetMessage.NothingToToggle -> "Adjust timing or mark an event before saving an offset."
    is PairOffsetMessage.ReversalUnavailable -> "Offset baseline is unknown; automatic reversal is unavailable."
    is PairOffsetMessage.NotConfirmed -> "Offset change could not be confirmed; saved preference retained."
    is PairOffsetMessage.UnavailableInWindow -> "Offset adjustment is unavailable in the current playback window."
    is PairOffsetMessage.ChangedOutside -> "Playback changed outside the saved offset; its baseline is unknown."
    is PairOffsetMessage.RecoveryRestored -> "Alignment restored after a feed moved on its own; it remains an estimate."
    is PairOffsetMessage.MarkedReapplied ->
        "Saved marked timestamps reapplied; relative offset baseline remains unknown."
    is PairOffsetMessage.EstimateReapplied ->
        "Previous offset reapplied as an estimate; relative offset baseline remains unknown."
    is PairOffsetMessage.MarkedApplied -> "Saved marked timestamps applied; alignment remains an estimate."
    is PairOffsetMessage.SavedRequested -> "Saved offset requested for this session; alignment remains an estimate."
    is PairOffsetMessage.SavingMarked -> "Saving marked timestamps; relative offset baseline remains unknown."
    is PairOffsetMessage.NotRemembered -> "Timing changed, but its unknown baseline cannot be remembered as an offset."
    is PairOffsetMessage.Saving -> "Saving pair offset…"
    is PairOffsetMessage.SavedMarkAgain -> "Pair offset saved. Mark again to save a timestamp mapping for this timing."
    is PairOffsetMessage.Saved -> "Pair offset saved."
    is PairOffsetMessage.NotSaved -> "Offset kept for this session; it could not be saved."
    is PairOffsetMessage.HostReason -> hostReason(message.id)
}
