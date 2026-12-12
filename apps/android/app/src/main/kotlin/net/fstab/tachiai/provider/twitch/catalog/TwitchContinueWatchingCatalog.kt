package net.fstab.tachiai.provider.twitch.catalog

import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import net.fstab.tachiai.core.TwitchContinueWatchingNext
import net.fstab.tachiai.core.TwitchContinueWatchingStep
import net.fstab.tachiai.core.twitchContinueWatchingFailure
import net.fstab.tachiai.core.twitchContinueWatchingFirst
import net.fstab.tachiai.core.twitchContinueWatchingNext
import net.fstab.tachiai.core.twitchContinueWatchingPolicy
import net.fstab.tachiai.presentation.ProviderId
import net.fstab.tachiai.provider.catalog.*

// Optional provider-owned shelf. A valid Following grant alone never proves
// private collection access; refusal never clears that independently valid grant.
internal class TwitchContinueWatchingCatalog(
    private val delegate: ProviderCatalog,
    private val session: TwitchCatalogSession,
    private val transportFactory: (() -> Boolean) -> TwitchContinueWatchingTransport,
    private val canUse: () -> Boolean,
    private val monotonicMs: () -> Long = { System.nanoTime() / 1_000_000 },
    private val wallMs: () -> Long = System::currentTimeMillis,
    private val cleanupWaitMs: Long = 1000,
) : ProviderCatalog by delegate {
    init { require(delegate.providerId == ProviderId("twitch") && delegate.instanceId == session.instanceId && cleanupWaitMs in 1..5000) }
    private class Admission(val revision: Long, val lease: TwitchCatalogLease, val began: Long)
    private class Proof(val admission: Admission, var seed: TwitchContinueWatchingPage?)
    private class Active(val transport: TwitchContinueWatchingTransport, waitMs: Long) {
        val close = TwitchCollectionCleanupReceipt(transport, TwitchContinueWatchingTransport::close, waitMs, cleanupWorkers)
    }
    private companion object {
        // The shared core's proof policy (#1501).
        val DEADLINE_MS = twitchContinueWatchingPolicy().deadlineMs
        val INVALID_SENTINEL = twitchContinueWatchingPolicy().sentinelToken
        private val cleanupWorkers = ThreadPoolExecutor(2, 2, 0, TimeUnit.MILLISECONDS,
            ArrayBlockingQueue<Runnable>(4), { task -> Thread(task, "twitch-collection-owner-close").apply { isDaemon = true } })
    }
    private val operationLock = Any()
    private val lock = Any()
    private var revision = 0L
    private var closed = false
    private var delegateClosed = false
    private var proof: Proof? = null
    private var active: Active? = null

    private fun local(admission: Admission): Boolean = synchronized(lock) {
        !closed && revision == admission.revision && !TwitchContinueWatchingAdmission.poisoned(instanceId)
    }
    // Protected reads and route-owner callbacks stay off the memory monitor.
    // The second memory check rejects a close/pause racing a held final read.
    private fun current(admission: Admission): Boolean {
        if (!local(admission)) return false
        val now = monotonicMs()
        if (now < admission.began || now - admission.began >= DEADLINE_MS) return false
        val allowed = try { canUse() && session.isCurrent(admission.lease) } catch (_: Throwable) { false }
        return allowed && local(admission) && monotonicMs().let { it >= admission.began && it - admission.began < DEADLINE_MS }
    }
    private fun requireCurrent(admission: Admission) {
        if (!current(admission)) throw TwitchContinueWatchingException(TwitchContinueWatchingFailure.CANCELLED)
    }
    private fun clearProof() = synchronized(lock) { proof = null }
    private fun poison(owner: Any) {
        synchronized(lock) { proof = null; closed = true; revision++ }
        TwitchContinueWatchingAdmission.poison(instanceId, owner)
        TwitchContinueWatchingAdmission.poison(instanceId, this)
    }
    private fun request(admission: Admission, token: String): TwitchContinueWatchingResponse {
        requireCurrent(admission)
        val transport = transportFactory { current(admission) }
        val owned = Active(transport, cleanupWaitMs)
        synchronized(lock) { active = owned }
        var returning = false
        try {
            requireCurrent(admission)
            if (transport.collectionId != TWITCH_CONTINUE_WATCHING_ID)
                throw TwitchContinueWatchingException(TwitchContinueWatchingFailure.POLICY_REFUSED)
            val response = transport.fetch(token, admission.lease.userId, wallMs())
            requireCurrent(admission)
            if (response.collectionId != TWITCH_CONTINUE_WATCHING_ID)
                throw TwitchContinueWatchingException(TwitchContinueWatchingFailure.INVALID_RESPONSE)
            if (response.page?.userId?.let { it != admission.lease.userId } == true)
                throw TwitchContinueWatchingException(TwitchContinueWatchingFailure.USER_MISMATCH)
            returning = true
            return response
        } finally {
            if (!owned.close.await() || !transport.cleanupConfirmed) {
                poison(owned)
                throw TwitchContinueWatchingException(TwitchContinueWatchingFailure.CLEANUP_FAILED)
            }
            synchronized(lock) { if (active === owned) active = null }
            if (returning) requireCurrent(admission)
        }
    }
    // The requests from `step` until Twitch's answer is the page, each
    // decided by the shared core (#1552); a refusal fails the policy.
    private fun answer(admission: Admission, step: TwitchContinueWatchingStep): TwitchContinueWatchingResponse {
        var sent = step
        while (true) {
            val response = request(admission,
                if (sent == TwitchContinueWatchingStep.SENTINEL) INVALID_SENTINEL else admission.lease.accessToken)
            when (val next = twitchContinueWatchingNext(sent, response.status)) {
                is TwitchContinueWatchingNext.Send -> sent = next.step
                is TwitchContinueWatchingNext.Read -> return response
                is TwitchContinueWatchingNext.Refused ->
                    throw TwitchContinueWatchingException(TwitchContinueWatchingFailure.POLICY_REFUSED)
            }
        }
    }
    private fun admission(): Admission? {
        if (synchronized(lock) { closed } || TwitchContinueWatchingAdmission.poisoned(instanceId) ||
            !try { canUse() } catch (_: Throwable) { false }) return null
        val local = synchronized(lock) { revision }
        val lease = session.validate().lease ?: return null
        return Admission(local, lease, monotonicMs()).takeIf(::current)
    }
    private fun verified(admission: Admission): Proof {
        val existing = synchronized(lock) { proof }
        if (existing != null && existing.admission.lease === admission.lease && current(existing.admission)) return existing
        clearProof()
        // Only an observed HTTP denial proves the sentinel lacked access. A
        // 200/null currentUser or guessed GraphQL error text does not prove it.
        // The shared core orders the proof's requests (#1552).
        val accepted = answer(admission, twitchContinueWatchingFirst(true))
        requireCurrent(admission)
        val value = Proof(admission, checkNotNull(accepted.page))
        synchronized(lock) { if (!local(admission)) throw TwitchContinueWatchingException(TwitchContinueWatchingFailure.CANCELLED); proof = value }
        return value
    }
    override fun capabilities(): CatalogCapabilities = synchronized(operationLock) {
        val original = delegate.capabilities()
        val access = if (original.browse != CatalogAccess.AVAILABLE) { clearProof(); original.browse } else try {
            val admitted = admission()
            if (admitted == null) { clearProof(); CatalogAccess.NOT_VERIFIED }
            else { val checked = verified(admitted); requireCurrent(checked.admission); CatalogAccess.AVAILABLE }
        } catch (_: Throwable) { clearProof(); CatalogAccess.NOT_VERIFIED }
        original.copy(collections = original.collections + TWITCH_CATALOG_LABELS.collection(TWITCH_CONTINUE_WATCHING_ID, access))
    }
    override fun browse(query: CatalogQuery): CatalogResult<CatalogPage> {
        if (query.collectionId != TWITCH_CONTINUE_WATCHING_ID) {
            synchronized(lock) { proof?.seed = null }
            return delegate.browse(query)
        }
        if (query.cursor != null || query.search != null || query.parent != null)
            return CatalogResult.Failure(CatalogFailure.INVALID_INPUT)
        return synchronized(operationLock) {
            try {
                val admitted = admission() ?: return@synchronized CatalogResult.Failure(CatalogFailure.NOT_VERIFIED)
                val checked = verified(admitted)
                requireCurrent(checked.admission)
                val seed = synchronized(lock) { checked.seed.also { checked.seed = null } }
                val page = seed ?: checkNotNull(answer(admitted, twitchContinueWatchingFirst(false)).page)
                requireCurrent(admitted)
                // A seed can only publish under the exact proof's live lease.
                requireCurrent(checked.admission)
                CatalogResult.Value(CatalogPage(page.entries))
            } catch (error: Throwable) {
                clearProof()
                val category = (error as? TwitchContinueWatchingException)?.category
                // The shared core's failure rule (#1552).
                CatalogResult.Failure(twitchContinueWatchingFailure(category == TwitchContinueWatchingFailure.NETWORK_FAILED).catalog())
            }
        }
    }
    override fun close() {
        val pending = synchronized(lock) {
            if (delegateClosed) return
            delegateClosed = true
            closed = true; revision++; proof = null; active
        }
        // Both operations signal/schedule; the worker owns final confirmation.
        pending?.close?.start()
        delegate.close()
    }
    override fun toString() = "TwitchContinueWatchingCatalog(redacted)"
}
