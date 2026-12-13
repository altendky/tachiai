package net.fstab.tachiai.platform.media

import net.fstab.tachiai.core.FeedSample
import net.fstab.tachiai.core.FeedSide
import net.fstab.tachiai.core.PlayAction
import net.fstab.tachiai.core.PlayEvent
import net.fstab.tachiai.core.PlayState
import net.fstab.tachiai.core.PlayStep
import net.fstab.tachiai.core.PlayUpdate
import net.fstab.tachiai.core.ViewerStatus
import net.fstab.tachiai.core.playNext

// What Play's transport (the pair, or the controller over one feed) does for
// the shared core's steps.
internal interface NativePlayHost {
    // As the Pause control, with its own status; whether every feed paused.
    fun pause(): Boolean
    fun read(): List<FeedSample>
    fun admit(state: PlayState): PlayEvent.Admitted
    fun seek(state: PlayState, side: FeedSide, targetMs: Long): PlayEvent.Sought
    // Whether this host has an owner retire stale feeds, and doing so.
    val isolates: Boolean get() = false
    fun isolate(state: PlayState, side: FeedSide) = PlayEvent.Isolated(isolated = false, remaining = false)
    fun focus(): Boolean
    fun play(sides: List<FeedSide>): Boolean
    fun status(value: ViewerStatus)
    fun adjustmentValid(value: Boolean) {}
}

// Carries out Play's steps (playNext, #1558) until it is over, starts again
// for the feeds left, or reaches a stale feed this host does not retire.
internal fun drivePlay(first: PlayUpdate, host: NativePlayHost): PlayUpdate {
    var update = first
    while (true) {
        update.adjustmentValid?.let(host::adjustmentValid)
        update.status?.let(host::status)
        val state = update.state
        if (state.step == PlayStep.ISOLATE_ADMITTING && !host.isolates) return update
        val event = when (val action = update.action) {
            PlayAction.CancelPending -> PlayEvent.Canceled(host.pause())
            PlayAction.Read -> PlayEvent.Read(host.read())
            PlayAction.Admit -> host.admit(state)
            is PlayAction.Seek -> host.seek(state, action.side, action.targetMs)
            is PlayAction.Isolate -> host.isolate(state, action.side)
            PlayAction.Focus -> PlayEvent.Focused(host.focus())
            is PlayAction.Play -> PlayEvent.Played(host.play(action.sides))
            PlayAction.Pause -> PlayEvent.Paused(host.pause())
            PlayAction.Restart, is PlayAction.Finish -> return update
        }
        update = playNext(state, event)
    }
}
