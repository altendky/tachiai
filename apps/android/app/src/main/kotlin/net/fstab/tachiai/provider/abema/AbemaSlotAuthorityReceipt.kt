package net.fstab.tachiai.provider.abema

import net.fstab.tachiai.core.AbemaSlotReceipt
import net.fstab.tachiai.core.AbemaSlotReceiptRun
import net.fstab.tachiai.core.abemaSlotReceipt
import net.fstab.tachiai.core.abemaSlotReceiptCheck

// This immutable scope belongs to one native run, not to the shared account's
// cached identity proof. The client supplies durable grant/owner checks.
internal class AbemaSlotAuthorityScope(
    val client: Any,
    val instanceId: String,
    val ownerProof: String,
    val sourceProof: String,
    val channelId: String,
    val slotId: String,
    val run: Long,
    val playbackDeadline: Long,
) {
    override fun toString() = "AbemaSlotAuthorityScope(redacted)"
}

// When a receipt is published and stays current is the shared core's rule
// (#1374); this holds its scope identity, its state and the lock.
internal class AbemaSlotAuthorityReceipt private constructor(
    private val scope: AbemaSlotAuthorityScope,
    private var state: AbemaSlotReceipt,
) {
    companion object {
        fun publish(scope: AbemaSlotAuthorityScope, expiresAtMs: Long, beganWall: Long,
            beganElapsed: Long, readinessDeadline: Long, wall: Long, elapsed: Long): AbemaSlotAuthorityReceipt? =
            abemaSlotReceipt(AbemaSlotReceiptRun(scope.run, beganWall, beganElapsed, readinessDeadline, scope.playbackDeadline),
                expiresAtMs, wall, elapsed)?.let { AbemaSlotAuthorityReceipt(scope, it) }
    }
    private val lock = Any()

    val expiresAtMs: Long get() = state.expiresAtMs

    // RAM/clock only: safe for native presentation admission and the main
    // monitor. A lost scope or clock rollback permanently ends authority.
    fun current(expected: AbemaSlotAuthorityScope, wallMs: () -> Long, elapsedMs: () -> Long): Boolean = synchronized(lock) {
        currentLocked(expected, wallMs(), elapsedMs())
    }

    fun current(expected: AbemaSlotAuthorityScope, wall: Long, elapsed: Long): Boolean = synchronized(lock) {
        currentLocked(expected, wall, elapsed)
    }

    private fun currentLocked(expected: AbemaSlotAuthorityScope, wall: Long, elapsed: Long): Boolean {
        val check = abemaSlotReceiptCheck(state, expected === scope, wall, elapsed)
        state = check.receipt
        return check.current
    }
    override fun toString() = "AbemaSlotAuthorityReceipt(redacted)"
}
