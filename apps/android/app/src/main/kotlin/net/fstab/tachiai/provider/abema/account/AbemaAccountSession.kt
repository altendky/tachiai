package net.fstab.tachiai.provider.abema.account

import net.fstab.tachiai.core.AbemaAccountGrantTimes
import net.fstab.tachiai.core.AbemaAccountSessionEvent
import net.fstab.tachiai.core.AbemaAccountSessionState
import net.fstab.tachiai.core.abemaAccountSessionStart
import net.fstab.tachiai.core.abemaAccountSessionStep

internal enum class AbemaAccountStatus { MISSING, UNVERIFIED, PAUSED, CONNECTED, RECONNECT_REQUIRED, NOT_VERIFIED, TEMPORARY, STORAGE_FAILED }
internal fun AbemaAccountStatus.core() = net.fstab.tachiai.core.AbemaAccountStatus.valueOf(name)
internal fun net.fstab.tachiai.core.AbemaAccountStatus.android() = AbemaAccountStatus.valueOf(name)
internal fun AbemaAccountFailure.core() = net.fstab.tachiai.core.AbemaAccountFailure.valueOf(name)
// A saved grant's public times, for the shared core's session.
internal fun AbemaStoredAccount.times() = AbemaAccountGrantTimes(acceptedWallMs, grant.expiresAtMs)
internal class AbemaAccountLease internal constructor(val grant: AbemaAccountGrant, private val current: () -> Boolean) {
    fun usable() = current()
    override fun toString() = "AbemaAccountLease(redacted)"
}

// No persisted 'validated' bit. Every recreated/resumed session needs a fresh
// profile identity check with the saved grant through this captured owner.
// Pausing drops all usable account leases. The status, validation and latest
// usable wall time are the shared core's session (#1374): this class keeps the
// grant, its store revision and generation, and sends each change to the core
// under its monitor.
internal class AbemaAccountSession(private val store: AbemaAccountGrantStore,
    private val wallMs: () -> Long, private val canUse: () -> Boolean) {
    private val lock = Any()
    private var record: AbemaStoredAccount? = null
    private var loadedRevision: Long? = null
    private var foreground = true
    private var generation = 0L
    // Its validation always belongs to the loaded revision.
    private var state: AbemaAccountSessionState = abemaAccountSessionStart()
    // Under the monitor only.
    private fun apply(event: AbemaAccountSessionEvent): Boolean {
        val step = abemaAccountSessionStep(state, event)
        state = step.state
        return step.usable
    }
    fun status(): AbemaAccountStatus = synchronized(lock) {
        val value = record
        if (state.status == net.fstab.tachiai.core.AbemaAccountStatus.CONNECTED && value != null)
            apply(AbemaAccountSessionEvent.Observed(value.times(), wallMs(), loadedRevision?.let(store::usable) == true))
        state.status.android()
    }
    // The loaded grant's expiry, for a section that shows it connected.
    fun expiresAtMs(): Long? = synchronized(lock) { record?.grant?.expiresAtMs }
    fun load() {
        val run = synchronized(lock) { apply(AbemaAccountSessionEvent.Loading); loadedRevision = null; ++generation }
        try {
            val snapshot = store.readSnapshot()
            synchronized(lock) { if (generation == run) {
                record = snapshot.record; loadedRevision = snapshot.revision
                unvalidated()
            } }
        } catch (_: Exception) { synchronized(lock) { if (generation == run) { record = null; apply(AbemaAccountSessionEvent.StorageFailed) } } }
    }
    fun setForeground(value: Boolean) = synchronized(lock) {
        foreground = value; generation++
        unvalidated()
    }
    fun invalidateValidation() = synchronized(lock) {
        generation++
        unvalidated()
    }
    // Paused in the background, else missing or unverified (the shared core's rule).
    private fun unvalidated() { apply(AbemaAccountSessionEvent.Unvalidated(record != null, foreground)) }
    private class Snapshot(val record: AbemaStoredAccount, val revision: Long, val generation: Long, val validated: Boolean)
    // Only scalar checks run under the session monitor. Protected owner checks,
    // decoding and serialized disk I/O happen after capturing this generation.
    private fun capture(expected: AbemaStoredAccount? = null, validated: Boolean = false): Snapshot? = synchronized(lock) {
        val value = record ?: return null
        val revision = loadedRevision ?: return null
        if (!foreground || (expected != null && value !== expected)) return null
        if (!store.usable(revision)) { apply(AbemaAccountSessionEvent.RevisionLost); return null }
        if (validated && !state.validated) return null
        Snapshot(value, revision, generation, state.validated)
    }
    private fun current(value: Snapshot, validated: Boolean = false): Boolean =
        foreground && generation == value.generation && record === value.record && loadedRevision == value.revision &&
            store.usable(value.revision) && (!validated || state.validated)
    private fun currentGeneration(run: Long) = synchronized(lock) { foreground && generation == run }
    private fun valid(value: Snapshot): Long? {
        if (!synchronized(lock) { current(value) }) return null
        val now = wallMs()
        // The owner check and decoding stay outside the monitor; the core
        // decides whether the grant is usable at this time.
        val admitted = canUse() &&
            runCatching { decodedAbemaGrant(value.record.grant.bearer, value.record.grant.userId, now).expiresAtMs == value.record.grant.expiresAtMs }.getOrDefault(false)
        return synchronized(lock) {
            if (!current(value)) null
            else if (apply(AbemaAccountSessionEvent.Used(value.record.times(), now, admitted))) now else null
        }
    }
    fun candidate(): AbemaStoredAccount? {
        val value = capture() ?: return null
        if (valid(value) == null) return null
        return synchronized(lock) { value.record.takeIf { current(value) } }
    }
    fun acceptExisting(expected: AbemaStoredAccount, profileId: String): Boolean {
        if (profileId != expected.grant.userId) return false
        val value = capture(expected) ?: return false
        if (valid(value) == null) return false
        return synchronized(lock) {
            if (!current(value)) false
            else { apply(AbemaAccountSessionEvent.Validated); true }
        }
    }
    // [device]: a TV sign-in's device session, saved with the grant (#1989).
    fun acceptReplacement(grant: AbemaAccountGrant, profileId: String,
        expectedRevision: Long, canCommitLocally: (() -> Boolean)? = null, device: AbemaDeviceSessionValues? = null,
        canCommit: () -> Boolean): Boolean {
        if (profileId != grant.userId) return false
        val prior = capture()
        val (run, minimumWall) = synchronized(lock) { if (!foreground) return false; generation to state.lastWallMs }
        if (!canUse() || !currentGeneration(run)) return false
        var restored: AbemaAccountSnapshot? = null
        var accepted = false
        return try {
            if (!canCommit()) return false
            accepted = withAbemaAccountReplacement(store, grant, profileId, expectedRevision, minimumWall, wallMs,
                onRestored = { restored = it }, device = device,
                // Android callers supply a memory-only admission here. Full
                // protected owner checks bracket publication outside disk I/O.
                canCommit = { currentGeneration(run) &&
                    (canCommitLocally?.invoke() ?: (canUse() && canCommit())) && currentGeneration(run) }) { snapshot, now ->
                val replacement = snapshot.record ?: return@withAbemaAccountReplacement false
                if (!currentGeneration(run) || !canUse() || !canCommit() || !currentGeneration(run)) false
                else synchronized(lock) {
                    if (generation != run || !apply(AbemaAccountSessionEvent.Replaced(replacement.times(), now,
                            foreground && store.usable(snapshot.revision)))) false
                    else { record = replacement; loadedRevision = snapshot.revision; true }
                }
            }
            accepted
        } catch (_: Exception) { synchronized(lock) { if (generation == run) apply(AbemaAccountSessionEvent.StorageFailed) }; false }
        finally { if (!accepted) {
            if (prior != null && prior.revision == expectedRevision) restored?.let { recoverPrior(prior, it, run) }
        } }
    }
    private fun recoverPrior(prior: Snapshot, restored: AbemaAccountSnapshot, run: Long) {
        val value = restored.record ?: return
        val original = prior.record
        if (prior.generation != run || value.grant.userId != original.grant.userId || value.grant.bearer != original.grant.bearer ||
            value.grant.expiresAtMs != original.grant.expiresAtMs || value.acceptedWallMs != original.acceptedWallMs || value.generation != original.generation) return
        if (!currentGeneration(run) || !store.usable(restored.revision) || !canUse() || !currentGeneration(run)) return
        val now = wallMs()
        val consistent = runCatching { decodedAbemaGrant(value.grant.bearer, value.grant.userId, now).expiresAtMs == value.grant.expiresAtMs }.getOrDefault(false)
        synchronized(lock) {
            if (!foreground || generation != run || record !== original || loadedRevision != prior.revision || !store.usable(restored.revision)) return
            // Connected again if it was validated, else unverified.
            if (!apply(AbemaAccountSessionEvent.Adopted(value.times(), now, prior.validated, consistent))) return
            record = value; loadedRevision = restored.revision
        }
    }
    private fun leaseUsable(value: Snapshot): Boolean {
        if (!synchronized(lock) { current(value, true) }) return false
        if (valid(value) == null) return false
        return synchronized(lock) { current(value, true) }
    }
    fun lease(): AbemaAccountLease? {
        val value = capture(validated = true) ?: return null
        if (!leaseUsable(value)) return null
        return AbemaAccountLease(value.record.grant) { leaseUsable(value) }
    }
    fun forgetImmediately() = synchronized(lock) {
        store.invalidateForget(); generation++; record = null; loadedRevision = null; apply(AbemaAccountSessionEvent.Forgotten)
    }
    fun failed(category: AbemaAccountFailure) {
        val run = synchronized(lock) { generation }
        // A refused new connection leaves the prior usable grant intact. The
        // owner check is outside the monitor so pause/Forget can revoke it.
        if (lease() != null) return
        // No validated grant is kept: the failure sets the status.
        synchronized(lock) { if (generation == run) {
            apply(AbemaAccountSessionEvent.Failed(category.core(), null, 0L, false))
        } }
    }
    override fun toString() = "AbemaAccountSession(redacted)"
}
