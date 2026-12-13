package net.fstab.tachiai.platform.network

import net.fstab.tachiai.core.InstanceRoutes
import net.fstab.tachiai.core.OwnerRead
import net.fstab.tachiai.core.RouteAnswer
import net.fstab.tachiai.core.RouteBindingState
import net.fstab.tachiai.core.RouteEvent
import net.fstab.tachiai.core.RouteQuery
import net.fstab.tachiai.core.RouteRefusal
import net.fstab.tachiai.core.RouteService
import net.fstab.tachiai.core.RouteSettings
import net.fstab.tachiai.core.routeFor

// A binding pins its first reconciled candidate. Foreground admission can pause
// independently; an observed configuration mismatch/read failure cannot recover
// on this same binding even if the old configuration is restored later.
// Closed first cause of a binding's refusal (#729), for diagnostics only.
internal typealias ProviderRouteRefusal = RouteRefusal

// An account, catalog or playback operation's claim on one candidate: the
// shared core's binding (#991 R4), in a route engine of its own because a
// binding needs only its instance's settings and never waits on playback.
// Each check's caller supplies the instance's configured routes it read (its
// pool) as BindingChecked; the engine pins, refuses and answers
// route_for(Binding). Any change to that instance's pool refuses for good;
// the next operation opens a new binding on the current pool (D1).
internal class ProviderRouteAdmission(expectedProof: String? = null) {
    private val engine = RouteOwnershipEngine()
    private val binding = engine.newId()
    private val expected = expectedProof
    @Volatile private var opened = false
    init { require(expectedProof == null || validProof(expectedProof)) }

    private fun state(): RouteBindingState? = engine.read { state -> state?.bindings?.firstOrNull { it.binding == binding } }
    val ownerProof: String? get() = state()?.pinned ?: expected
    fun canContinue(): Boolean = state()?.refusal == null
    // Why this binding first refused, or null while it has not.
    val refusal: ProviderRouteRefusal? get() = state()?.refusal

    // readOwner reads the instance's current routes while resolving the
    // pinned candidate (or the first, before a pin) as the caller's own owner.
    // A typed pool failure means the pin no longer resolves; any other failure
    // or a null result is an unreadable owner.
    fun check(canRemainActive: () -> Boolean = { true }, readCancelled: () -> Boolean = { false },
        readOwner: (String?) -> InstanceRoutes?): Boolean {
        if (!canContinue() || !canRemainActive() || readCancelled()) return false
        val result = runCatching { readOwner(ownerProof) }
        val routes = result.getOrNull()
        // Cancellation is not evidence of a changed/unreadable owner. An actual
        // observed mismatch still revokes even if the same read was canceled.
        val read = when {
            result.exceptionOrNull() is ProviderRoutePoolException -> OwnerRead.Snapshot(RouteSettings(emptyList()))
            routes != null -> OwnerRead.Snapshot(RouteSettings(listOf(routes)))
            readCancelled() -> OwnerRead.Cancelled
            else -> OwnerRead.Failed
        }
        synchronized(engine.lock) {
            if (!opened) {
                // The binding's instance is the one its first read names; a
                // cancelled first read names none.
                if (routes == null && read is OwnerRead.Cancelled) return false
                opened = true
                engine.apply(0, RouteEvent.BindingOpened(binding, routes?.instanceId.orEmpty(),
                    routes?.service ?: RouteService.ABEMA, expected))
            }
        }
        val owner = state()
        // A read naming another instance or service is not this binding's pool.
        val checked = if (routes != null && owner != null && (owner.instanceId != routes.instanceId || owner.service != routes.service))
            OwnerRead.Snapshot(RouteSettings(emptyList())) else read
        // The check was active when it read; a pause during the read refuses
        // only this caller (below), while an observed change still refuses.
        // The answer is this check's own, read under the same lock as its step.
        var answer: RouteAnswer = RouteAnswer.Unknown
        engine.apply(0, RouteEvent.BindingChecked(binding, checked, true)) { state, _ ->
            answer = routeFor(state, RouteQuery.Binding(binding))
        }
        return answer is RouteAnswer.Use && canRemainActive() && !readCancelled()
    }

    override fun toString() = "ProviderRouteAdmission(redacted)"
    private fun validProof(value: String) = value.matches(Regex("[a-f0-9]{64}"))
}

// Whether a playing feed's operation may go on (see ViewerRouteRun.ownerCheck),
// and the playback run it asks, which tells its operations from another run's.
internal class RunFollower(val run: Any, private val check: () -> Boolean?) : () -> Boolean? {
    override fun invoke() = check()
    override fun toString() = "RunFollower(redacted)"
}
