package net.fstab.tachiai.provider.abema.account

import net.fstab.tachiai.core.AbemaValidationField
import net.fstab.tachiai.core.revealAbemaValidationContextValue

// Fresh guest proof for a worker-owned account validation only. This is not a
// challenge, account grant, public metadata, saved state or durable credential.
internal class AbemaAccountValidationContext(val guestId: String, val guestBearer: String,
    val deadlineElapsedMs: Long) {
    init {
        require(accountId(guestId))
        require(guestBearer.length in 1..8192 && guestBearer.all { it.code in 33..126 })
        require(deadlineElapsedMs >= 0)
    }
    override fun toString() = "AbemaAccountValidationContext(redacted)"
}

// The shared core reads the projection (#991).
internal fun decodeAbemaAccountValidationContext(text: String, originalDeadlineElapsedMs: Long,
    nowElapsedMs: Long): AbemaAccountValidationContext {
    fun field(field: AbemaValidationField) =
        coreAccount { revealAbemaValidationContextValue(text, originalDeadlineElapsedMs, nowElapsedMs, field) }
    val id = field(AbemaValidationField.GUEST_ID)
    val bearer = field(AbemaValidationField.GUEST_BEARER)
    try { return AbemaAccountValidationContext(id, bearer, originalDeadlineElapsedMs) }
    catch (_: Exception) { accountRefused() }
}
