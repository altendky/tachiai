package net.fstab.tachiai.feature.presentation

import net.fstab.tachiai.core.FeedFailure
import net.fstab.tachiai.core.OwnerRead
import net.fstab.tachiai.core.PlayerFailureCategory
import net.fstab.tachiai.core.RouteAnswer
import net.fstab.tachiai.core.routeFeedMoving
import net.fstab.tachiai.core.RouteCandidate
import net.fstab.tachiai.core.RouteChoice
import net.fstab.tachiai.core.RouteEffect
import net.fstab.tachiai.core.RouteEngineState
import net.fstab.tachiai.core.RouteEvent
import net.fstab.tachiai.core.RouteFeedSlot
import net.fstab.tachiai.core.RouteNotice
import net.fstab.tachiai.core.RouteQuery
import net.fstab.tachiai.core.RouteRunState
import net.fstab.tachiai.core.RouteStatusLine
import net.fstab.tachiai.core.RunScope
import net.fstab.tachiai.platform.network.RouteCaller
import net.fstab.tachiai.platform.network.RouteEffectOwner
import net.fstab.tachiai.platform.network.RouteOwnershipEngine
import net.fstab.tachiai.platform.network.RunFollower
import net.fstab.tachiai.platform.network.ProviderStartupRejection
import net.fstab.tachiai.presentation.PrototypeFeedFailure
import net.fstab.tachiai.presentation.toPrototype
import net.fstab.tachiai.core.render
import net.fstab.tachiai.core.routeNoticeText
import net.fstab.tachiai.core.routeStatusLineText

// One viewer's playback run in the process's route engine (#991 steps 5-6):
// its plan and holds (R5, R6), automatic route recovery (R7-R10) and
// configuration changes during playback (R12). The engine decides; the
// viewer carries out each effect with its existing code. Every effect for
// this run, whichever thread's step emitted it, reaches `carry` on the main
// thread through `post`, in the engine's order. PlaybackStarted's effects
// return to the caller of start(), which carries them once its routes exist.
internal class ViewerRouteRun(
    private val engine: RouteOwnershipEngine,
    private val nowMs: () -> Long,
    private val post: ((() -> Unit) -> Unit),
    private val onMain: () -> Boolean,
    private val carry: (ViewerRouteRun, List<RouteEffect>) -> Unit,
) {
    val run: Long = engine.newId()
    // Feed ids by viewer slot.
    private val feeds = LongArray(2) { engine.newId() }
    fun feed(slot: Int): Long = feeds[slot]
    fun slot(feed: Long): Int? = feeds.indexOf(feed).takeIf { it >= 0 }

    // The run as the engine last left it, mirrored under the engine's lock.
    @Volatile var state: RouteRunState? = null
        private set
    @Volatile private var version = 0L
    private var answered = -1L
    private val answers = arrayOfNulls<RouteAnswer.Feed>(2)
    @Volatile private var stopped = false
    private var paused: Boolean? = null
    // Each step's effects for this run, queued under the engine's lock in the
    // engine's order, whichever thread applied the step.
    private val queued = java.util.concurrent.ConcurrentLinkedQueue<List<RouteEffect>>()

    private val owner = object : RouteEffectOwner {
        override fun observe(state: RouteEngineState, effects: List<RouteEffect>) = observed(state, effects)
        override fun carry(effects: List<RouteEffect>) = deliver()
    }

    init { engine.registerRun(run, owner) }

    private fun mirror(engineState: RouteEngineState) {
        val current = engineState.runs.firstOrNull { it.run == run }
        if (current != state) { state = current; version++ }
    }

    private fun observed(engineState: RouteEngineState, effects: List<RouteEffect>) {
        mirror(engineState)
        if (effects.isNotEmpty() && !stopped) queued.add(effects)
    }

    // Carry out the queued effects on main, oldest first.
    private fun deliver() {
        if (onMain()) drain() else post { drain() }
    }

    private fun drain() {
        while (!stopped) carry(this, queued.poll() ?: return)
    }

    // Apply events for this run; their effects reach `carry` on main.
    fun send(event: RouteEvent) = send(listOf(event))
    fun send(events: List<RouteEvent>) {
        if (stopped) return
        engine.apply(nowMs(), events, RouteCaller.Run(run), ::observed)
        deliver()
    }

    // Worker only: an event carrying a fresh settings read, in read order.
    fun sendRead(read: () -> OwnerRead, event: (OwnerRead) -> List<RouteEvent>) {
        if (stopped) return
        engine.applyRead(nowMs, read, event, RouteCaller.Run(run), ::observed)
        deliver()
    }

    // Worker only: start playback with each instance's startup scope; returns
    // the start's effects for the caller to carry out once its routes exist.
    fun start(slots: List<RouteFeedSlot>, scopes: List<RunScope>, read: () -> OwnerRead): List<RouteEffect> =
        engine.applyRead(nowMs, read, { value -> listOf(RouteEvent.PlaybackStarted(run, slots, scopes, value)) },
            RouteCaller.Run(run)) { engineState, _ -> mirror(engineState) }

    // Worker only: an observed settings change during playback (R12). Only a
    // snapshot is evidence; an unreadable store changes nothing here.
    // Returns the read, or Cancelled once the run stopped.
    fun observeSettings(read: () -> OwnerRead): OwnerRead {
        var result: OwnerRead = OwnerRead.Cancelled
        sendRead({ read().also { result = it } }) { value ->
            if (value is OwnerRead.Snapshot) listOf(RouteEvent.SettingsObserved(value)) else emptyList()
        }
        return result
    }

    // A paused or held viewer starts no switch; changes wait for resume (R7, R12).
    fun paused(value: Boolean) {
        if (paused == value) return
        paused = value
        send(RouteEvent.PlaybackPaused(run, value))
    }

    // Main only: the feed's status line and pane (R11), refreshed when the
    // engine changed the run.
    fun answer(slot: Int): RouteAnswer.Feed? {
        if (answered != version) {
            answered = version
            for (index in 0..1) answers[index] = engine.query(RouteQuery.Feed(run, feeds[index])) as? RouteAnswer.Feed
        }
        return answers[slot]
    }

    // The engine's owner for an instance: the route the run plays through.
    fun owner(instanceId: String): RouteCandidate? = state?.owners?.firstOrNull { it.instanceId == instanceId }?.candidate

    // Whether the slot's feed is moving: in the active switch or queued (the
    // shared core's rule, #1381).
    fun moving(slot: Int): Boolean = state?.let { routeFeedMoving(it, feeds[slot]) } == true
    val switching get() = state?.let { it.switch != null || it.pending.isNotEmpty() } == true
    // A feed whose configured routes all failed retries them from the top.
    fun exhausted(slot: Int): Boolean = state?.feeds?.firstOrNull { it.feed == feeds[slot] }?.exhausted != null

    fun stop() {
        if (stopped) return
        engine.apply(nowMs(), RouteEvent.PlaybackStopped(run), RouteCaller.Run(run))
        stopped = true
        queued.clear()
        engine.unregisterRun(run, owner)
    }

    override fun toString() = "ViewerRouteRun(status only)"
}

// R6, R12: whether a playing feed's owner-bound operation (an ABEMA media
// request, a Twitch feed's connection) may continue: true while the run still
// plays the slot through this route (choice and configuration), false once it
// does not or the settings cannot be read, null for a cancelled read. Each
// check first passes a fresh settings read to the run, so a changed or removed
// route starts its switch before the operation is refused. Worker only.
internal fun ViewerRouteRun.ownerCheck(slot: Int, instanceId: String, choice: RouteChoice, configuration: String,
    read: () -> OwnerRead): RunFollower = RunFollower(this) {
    when (observeSettings(read)) {
        OwnerRead.Cancelled -> null
        OwnerRead.Failed -> false
        else -> owner(instanceId)?.let { it.choice == choice && it.configuration == configuration } == true && !moving(slot)
    }
}

// A feed failure the engine decided, as the viewer's record. A startup
// refusal keeps Android's own rejection when the viewer knows it, for its
// transport diagnostics.
internal fun FeedFailure.toPrototype(startup: ProviderStartupRejection? = null): PrototypeFeedFailure =
    PrototypeFeedFailure(reason, httpStatus, player?.code, transientPreparation, scheduledStartEpochMs,
        routes.map { it.toPrototype() }, this.startup?.let { reason ->
            startup?.takeIf { it.reason == reason } ?: ProviderStartupRejection(reason)
        }, liveStreamMissing = player?.category == PlayerFailureCategory.LIVE_STREAM_MISSING)

// The engine's status line and pane for a feed, in the core's English.
internal fun RouteAnswer.Feed?.statusText(): String? = this?.status?.let(::viewerRouteStatusLine)
internal fun RouteAnswer.Feed?.paneText(): String? = this?.pane?.let(::viewerRouteNotice)

private fun viewerRouteStatusLine(line: RouteStatusLine): String? = routeStatusLineText(line).render()
private fun viewerRouteNotice(notice: RouteNotice): String = routeNoticeText(notice).render()
