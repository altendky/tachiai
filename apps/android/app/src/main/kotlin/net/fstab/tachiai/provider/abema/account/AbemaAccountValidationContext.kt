package net.fstab.tachiai.provider.abema.account

// Fresh guest proof for a worker-owned account validation, or the guest a TV's
// ID and one-time password sign-in sends with (#2040). This is not a
// challenge, account grant, public metadata, saved state or durable credential.
internal class AbemaAccountValidationContext(val guestId: String, val guestBearer: String,
    val deadlineElapsedMs: Long) {
    init {
        require(accountId(guestId))
        require(validGuestBearer(guestBearer))
        require(deadlineElapsedMs >= 0)
    }
    override fun toString() = "AbemaAccountValidationContext(redacted)"
}

// The metadata runtime's fresh guest, whose ID and bearer the shared core
// read in its guest chain (#1300), for the validation's original deadline:
// expired unless that deadline is after now by at most 45 seconds.
internal fun abemaAccountValidationContext(guestId: String, guestBearer: String, originalDeadlineElapsedMs: Long,
    nowElapsedMs: Long): AbemaAccountValidationContext {
    if (nowElapsedMs < 0 || originalDeadlineElapsedMs <= nowElapsedMs || originalDeadlineElapsedMs - nowElapsedMs > 45_000)
        throw AbemaAccountException(AbemaAccountFailure.EXPIRED)
    try { return AbemaAccountValidationContext(guestId, guestBearer, originalDeadlineElapsedMs) }
    catch (_: Exception) { accountRefused() }
}
