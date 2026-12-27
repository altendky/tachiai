package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.PairOffsetRunAction
import net.fstab.tachiai.core.PairOffsetRunEvent
import net.fstab.tachiai.core.PairOffsetRunState
import net.fstab.tachiai.core.pairOffsetRunApply
import net.fstab.tachiai.core.pairOffsetRunStart

// One viewer run's pair offset flags around its session: loading, a read
// failure, the superseded startup restore, the lost baseline, a restore
// deferred until both feeds play (#618) and the incident's restore. The
// rules are the shared core's (#1557); the owner carries out the session,
// estimate and retry intent calls each event returns, in order.
internal class PairOffsetRun(pair: Boolean) {
    var state: PairOffsetRunState = pairOffsetRunStart(pair)
        private set

    val loading get() = state.loading
    val incidentRestore get() = state.incidentRestore

    fun apply(event: PairOffsetRunEvent): List<PairOffsetRunAction> =
        pairOffsetRunApply(state, listOf(event)).also { state = it.state }.outcomes.single().actions
}
