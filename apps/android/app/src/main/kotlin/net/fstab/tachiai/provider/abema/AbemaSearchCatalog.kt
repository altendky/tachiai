package net.fstab.tachiai.provider.abema

import java.util.UUID
import java.util.concurrent.atomic.AtomicReference
import net.fstab.tachiai.core.AbemaRequest
import net.fstab.tachiai.core.AbemaSearchGroup
import net.fstab.tachiai.core.AbemaSearchPosition
import net.fstab.tachiai.core.AbemaSearchRequestPlan
import net.fstab.tachiai.core.AbemaSearchStep
import net.fstab.tachiai.core.abemaRequestUrl
import net.fstab.tachiai.core.abemaSearchRequest
import net.fstab.tachiai.core.abemaSearchStep
import net.fstab.tachiai.presentation.coreKey
import net.fstab.tachiai.provider.catalog.*

// Summary prefixes continue through real module GETs. Provider offsets may
// overlap/omit changing results; these pages do not claim a server snapshot.
internal class AbemaSearchCatalog(
    private val delegate: ProviderCatalog,
    private val transportFactory: ((canRequest: () -> Boolean) -> AbemaSearchTransport)?,
    private val canPublish: () -> Boolean = { true },
) : ProviderCatalog by delegate {
    init { require(delegate.providerId.value == "abema" && net.fstab.tachiai.presentation.validProviderInstanceId(delegate.instanceId)) }
    // Where the search continues is the shared core's position (#991).
    private class Continuation(val token: String, val query: String, val position: AbemaSearchPosition, val revision: Long)
    private val lock = Any()
    private val operation = Any()
    private val active = AtomicReference<AbemaSearchTransport?>()
    private var revision = 0L
    private var continuation: Continuation? = null
    @Volatile private var closed = false
    @Volatile private var poisoned = false
    companion object { private val retained = java.util.concurrent.ConcurrentLinkedQueue<Any>() }
    private fun admitted(local: Long) = !closed && !poisoned && synchronized(lock) { revision == local }
    private fun current(local: Long) = admitted(local) && runCatching(canPublish).getOrDefault(false) && admitted(local)
    private fun clear() = synchronized(lock) { revision++; continuation = null }
    override fun capabilities(): CatalogCapabilities {
        val base = delegate.capabilities(); val local = synchronized(lock) { revision }
        return base.copy(search = if (transportFactory != null && current(local)) CatalogAccess.AVAILABLE else CatalogAccess.NOT_VERIFIED)
    }
    override fun browse(query: CatalogQuery): CatalogResult<CatalogPage> {
        if (query.search == null) { clear(); return delegate.browse(query) }
        // The query the shared core's search request admits (#991).
        if (query.parent != null || query.collectionId != null || abemaRequestUrl(AbemaRequest.Search(query.search, null, 0)) == null)
            return CatalogResult.Failure(CatalogFailure.INVALID_INPUT)
        return synchronized(operation) {
            if (query.cursor == null) clear()
            val local = synchronized(lock) { revision }
            if (!current(local)) { clear(); return@synchronized CatalogResult.Failure(CatalogFailure.ACCESS_REQUIRED) }
            val saved = synchronized(lock) {
                if (query.cursor == null) null else continuation?.takeIf { it.token == query.cursor && it.query == query.search && it.revision == local }
            }
            if (query.cursor != null && saved == null) { clear(); return@synchronized CatalogResult.Failure(CatalogFailure.INVALID_INPUT) }
            synchronized(lock) { continuation = null }
            val request = when (val plan = abemaSearchRequest(saved?.position)) {
                AbemaSearchRequestPlan.Summary -> AbemaSearchRequest(query.search)
                is AbemaSearchRequestPlan.Group -> AbemaSearchRequest(query.search, plan.groupId, plan.offset)
                AbemaSearchRequestPlan.Refused -> { clear(); return@synchronized CatalogResult.Failure(CatalogFailure.TEMPORARY) }
            }
            val factory = transportFactory ?: return@synchronized CatalogResult.Failure(CatalogFailure.NOT_VERIFIED)
            var transport: AbemaSearchTransport? = null; var cleanup = true
            val result = try {
                transport = factory { current(local) }; active.set(transport)
                if (!current(local)) CatalogResult.Failure(CatalogFailure.ACCESS_REQUIRED) else transport.fetch(request)
            } catch (_: Throwable) { CatalogResult.Failure(CatalogFailure.TEMPORARY) }
            finally {
                try { transport?.close() } catch (_: Throwable) {
                    cleanup = false; poisoned = true; closed = true; clear(); retained.add(this); transport?.let(retained::add)
                }
                if (cleanup) active.compareAndSet(transport, null)
            }
            if (!cleanup) return@synchronized CatalogResult.Failure(CatalogFailure.TEMPORARY)
            if (!current(local)) { clear(); return@synchronized CatalogResult.Failure(CatalogFailure.ACCESS_REQUIRED) }
            val reply = when (result) { is CatalogResult.Failure -> return@synchronized result; is CatalogResult.Value -> result.value }
            if (reply.request.query != request.query || reply.request.moduleId != request.moduleId || reply.request.offset != request.offset)
                return@synchronized CatalogResult.Failure(CatalogFailure.INVALID_INPUT)
            val rows = reply.modules.flatMap { it.entries }
            val step = abemaSearchStep(saved?.position,
                reply.modules.map { module -> AbemaSearchGroup(module.id, module.total, module.entries.map { it.resource.coreKey() }) })
            val listed = step as? AbemaSearchStep.Listed
                ?: run { clear(); return@synchronized CatalogResult.Failure(CatalogFailure.TEMPORARY) }
            val entries = listed.rows.map { rows[it] }
            val position = listed.next
            val next = if (position != null) UUID.randomUUID().toString() else null
            // An over-bound continuation is retained only to produce an
            // explicit refusal on More; null must mean observed exhaustion.
            val published = synchronized(lock) {
                if (!admitted(local)) false else {
                    continuation = if (next != null && position != null) Continuation(next, query.search, position, local) else null; true
                }
            }
            if (!published || !current(local)) { clear(); return@synchronized CatalogResult.Failure(CatalogFailure.ACCESS_REQUIRED) }
            CatalogResult.Value(CatalogPage(entries, next))
        }
    }
    override fun lookup(input: String): CatalogResult<CatalogEntry> { clear(); return delegate.lookup(input) }
    override fun refresh(resource: CatalogResource): CatalogResult<CatalogEntry> { clear(); return delegate.refresh(resource) }
    override fun resolve(resource: CatalogResource): CatalogResult<CatalogPlaybackResource> { clear(); return delegate.resolve(resource) }
    override fun close() {
        closed = true; clear()
        val transport = active.get()
        try { transport?.cancelActiveRequest() } catch (_: Throwable) { poisoned = true; retained.add(this); transport?.let(retained::add) }
        delegate.close()
    }
    override fun toString() = "AbemaSearchCatalog(redacted)"
}
