package net.fstab.tachiai.platform.network

import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import net.fstab.tachiai.core.Granularity
import net.fstab.tachiai.core.OwnerRead
import net.fstab.tachiai.core.RouteAnswer
import net.fstab.tachiai.core.RouteEffect
import net.fstab.tachiai.core.RouteEngineState
import net.fstab.tachiai.core.RouteEvent
import net.fstab.tachiai.core.RouteHolder
import net.fstab.tachiai.core.RouteQuery
import net.fstab.tachiai.core.RouteStep
import net.fstab.tachiai.core.RoutingCapabilities
import net.fstab.tachiai.core.ServiceRouting
import net.fstab.tachiai.core.routeEngineApply
import net.fstab.tachiai.core.routeFor

// Android's routing capabilities: each instance walks its own routes, and
// ABEMA's instances share one effective route (the process-wide WebView proxy).
internal val ANDROID_ROUTING = RoutingCapabilities(
    abema = ServiceRouting(Granularity.PER_INSTANCE, sharedEffectiveRoute = true),
    twitch = ServiceRouting(Granularity.PER_INSTANCE, sharedEffectiveRoute = false),
)

// Who carries out the effects of one startup scope or playback run. The
// engine emits some of them outside the step that caused them: a deadline
// tick, a settings change another worker read (R12) or a switch's completion.
internal interface RouteEffectOwner {
    // Under the engine's lock after every step another caller applied, with
    // this owner's effects from it, so a mirror or queue never misses one and
    // sees steps in order. Must not block or call back into the engine.
    fun observe(state: RouteEngineState, effects: List<RouteEffect>) {}
    // After the lock is released, on the thread that applied the step.
    fun carry(effects: List<RouteEffect>)
}

// The owner a step's effects are returned to.
internal sealed interface RouteCaller {
    data class Scope(val id: Long) : RouteCaller
    data class Run(val id: Long) : RouteCaller
}

// The shared core's route ownership engine (#991, core-route-ownership.md)
// behind one lock. The lock is held only while steps apply and owners observe
// the new state; effects are carried out after it is released. Each effect
// goes to the owner of its scope or run: the step's caller receives its own,
// and every other registered owner is handed theirs.
//
// The process has one engine (`process`): its startup scopes and playback
// runs share the settings it last observed, so a change any worker reads
// reaches the playing viewer (R12). Owner reads the engine compares (gates,
// the run's plan, the viewer's settings checks) are read and applied under
// `readLock`, so the engine never observes an older snapshot after a newer one.
internal class RouteOwnershipEngine(val lock: Any = Any(),
    private val capabilities: RoutingCapabilities = ANDROID_ROUTING,
    // Delivers the engine's wake-ups as Tick on this clock. Null leaves them
    // unused, for a private engine whose caller keeps its own alarm.
    private val wakeClock: (() -> Long)? = null) {
    companion object {
        // The process's engine, on the elapsed-realtime clock of its startup
        // scopes and viewer runs.
        val process: RouteOwnershipEngine by lazy {
            RouteOwnershipEngine(wakeClock = { android.os.SystemClock.elapsedRealtime() })
        }
        private val wakes = Executors.newSingleThreadScheduledExecutor { task ->
            Thread(task, "route-engine-wake").apply { isDaemon = true }
        }
    }
    private val readLock = Any()
    private var state: RouteEngineState? = null
    private val ids = AtomicLong()
    private val scopes = HashMap<Long, RouteEffectOwner>()
    private val runs = HashMap<Long, RouteEffectOwner>()
    // Ids whose state the engine may already have dropped when it emits
    // their last effects: a switch's walk scopes and switch ids, and the run
    // that last held each route.
    private val switchScopes = HashMap<Long, Long>()
    private val switches = HashMap<Long, Long>()
    private val routeRuns = HashMap<String, Long>()
    private var wake: ScheduledFuture<*>? = null
    private var wakeAtMs: Long? = null
    private var lastNowMs = Long.MIN_VALUE

    // Host ids for scopes, bindings, runs and feeds: unique in this engine.
    fun newId(): Long = ids.incrementAndGet()

    fun registerScope(scope: Long, owner: RouteEffectOwner) { synchronized(lock) { scopes[scope] = owner } }
    fun unregisterScope(scope: Long, owner: RouteEffectOwner) { synchronized(lock) { scopes.remove(scope, owner) } }
    fun registerRun(run: Long, owner: RouteEffectOwner) { synchronized(lock) { runs[run] = owner } }
    fun unregisterRun(run: Long, owner: RouteEffectOwner) {
        synchronized(lock) {
            if (runs.remove(run, owner)) {
                switchScopes.values.removeAll { it == run }
                switches.values.removeAll { it == run }
                routeRuns.values.removeAll { it == run }
            }
        }
    }

    // Apply events as one step each and return the effects for `caller`,
    // after every other owner received theirs. `observe` sees the new state
    // and the caller's effects under the lock.
    fun apply(nowMs: Long, event: RouteEvent, caller: RouteCaller? = null,
        observe: (RouteEngineState, List<RouteEffect>) -> Unit = { _, _ -> }): List<RouteEffect> =
        apply(nowMs, listOf(event), caller, observe)

    fun apply(nowMs: Long, events: List<RouteEvent>, caller: RouteCaller? = null,
        observe: (RouteEngineState, List<RouteEffect>) -> Unit = { _, _ -> }): List<RouteEffect> {
        if (events.isEmpty()) return emptyList()
        val (routed, owners) = synchronized(lock) {
            // Workers read the shared clock before they take the lock, so a
            // later step can carry an earlier reading. The engine would take
            // that as a clock that went backwards and retire recovery work;
            // on the process's clock it is the same instant.
            val now = if (wakeClock != null) maxOf(nowMs, lastNowMs) else nowMs
            lastNowMs = maxOf(lastNowMs, now)
            val applied = routeEngineApply(capabilities, state, events.map { RouteStep(now, it, emptyList()) })
            val previous = state
            state = applied.state
            remember(applied.state, previous)
            // The earliest pending deadline, rescheduled under the lock so a
            // later step's wake-up is never replaced by an earlier step's.
            scheduleWake(applied.state.wakeMs)
            val routed = route(applied.results.flatMap { it.effects })
            observe(applied.state, routed[caller].orEmpty())
            scopes.forEach { (id, owner) -> RouteCaller.Scope(id).let { key ->
                if (caller != key) runCatching { owner.observe(applied.state, routed[key].orEmpty()) }
            } }
            runs.forEach { (id, owner) -> RouteCaller.Run(id).let { key ->
                if (caller != key) runCatching { owner.observe(applied.state, routed[key].orEmpty()) }
            } }
            routed to routed.keys.filter { it != null && it != caller }.mapNotNull { key ->
                when (key) {
                    is RouteCaller.Scope -> scopes[key.id]
                    is RouteCaller.Run -> runs[key.id]
                    null -> null
                }?.let { it to routed.getValue(key) }
            }
        }
        owners.forEach { (owner, effects) -> runCatching { owner.carry(effects) } }
        return routed[caller].orEmpty()
    }

    // An owner read and the steps that carry it, applied in read order.
    fun applyRead(nowMs: () -> Long, read: () -> OwnerRead, events: (OwnerRead) -> List<RouteEvent>,
        caller: RouteCaller? = null, observe: (RouteEngineState, List<RouteEffect>) -> Unit = { _, _ -> }): List<RouteEffect> =
        synchronized(readLock) {
            val value = try { read() } catch (_: Throwable) { OwnerRead.Failed }
            apply(nowMs(), events(value), caller, observe)
        }

    fun query(query: RouteQuery): RouteAnswer = synchronized(lock) {
        state?.let { routeFor(it, query) } ?: RouteAnswer.Unknown
    }

    fun <T> read(block: (RouteEngineState?) -> T): T = synchronized(lock) { block(state) }

    private fun remember(current: RouteEngineState, previous: RouteEngineState?) {
        for (run in current.runs) {
            run.switch?.let { switch ->
                switches[switch.switch] = run.run
                switch.scope?.let { switchScopes[it] = run.run }
            }
        }
        // StopRoute names only the route: its last run holder before the step.
        for (snapshot in listOfNotNull(previous, current)) for (transport in snapshot.transports) {
            transport.holders.filterIsInstance<RouteHolder.Run>().firstOrNull()?.let { routeRuns[transport.route] = it.run }
        }
    }

    private fun route(effects: List<RouteEffect>): Map<RouteCaller?, List<RouteEffect>> {
        val routed = LinkedHashMap<RouteCaller?, MutableList<RouteEffect>>()
        // A switch's walk scope belongs to its run until a walker registers it.
        fun scope(id: Long): RouteCaller? =
            if (id >= 0 || scopes.containsKey(id)) RouteCaller.Scope(id) else switchScopes[id]?.let { RouteCaller.Run(it) }
        fun run(id: Long?): RouteCaller? = id?.let { RouteCaller.Run(it) }
        for (effect in effects) {
            val key: RouteCaller? = when (effect) {
                is RouteEffect.Progress -> scope(effect.scope)
                is RouteEffect.TryRoute -> scope(effect.scope)
                is RouteEffect.CancelAttempts -> scope(effect.scope)
                is RouteEffect.ScopeResult -> scope(effect.scope)
                is RouteEffect.RefuseBinding -> null
                is RouteEffect.StartRoute -> run(routeRuns[effect.route])
                is RouteEffect.StopRoute -> run(routeRuns[effect.route])
                is RouteEffect.ApplySharedRoute -> run(effect.run)
                is RouteEffect.RetireFeeds -> run(effect.run)
                is RouteEffect.RetireScopes -> run(effect.run)
                is RouteEffect.AwaitScopeCleanup -> run(switches[effect.switch])
                is RouteEffect.ReadSettings -> run(switches[effect.switch])
                is RouteEffect.RetryFeeds -> run(effect.run)
                is RouteEffect.FailFeeds -> run(effect.run)
                is RouteEffect.StopViewer -> run(effect.run)
                is RouteEffect.Notice -> run(effect.run)
                is RouteEffect.Diagnostic -> run(effect.run)
                is RouteEffect.ScheduleWake -> null
            }
            routed.getOrPut(key) { mutableListOf() } += effect
        }
        return routed
    }

    // Under the lock: deliver Tick at the engine's earliest deadline.
    private fun scheduleWake(atMs: Long?) {
        val clock = wakeClock ?: return
        if (atMs == wakeAtMs) return
        wakeAtMs = atMs
        wake?.cancel(false)
        wake = atMs?.let { at ->
            runCatching {
                wakes.schedule({ runCatching { apply(maxOf(clock(), at), RouteEvent.Tick) } },
                    (at - clock()).coerceAtLeast(0), TimeUnit.MILLISECONDS)
            }.getOrNull()
        }
    }

    override fun toString() = "RouteOwnershipEngine(status only)"
}
