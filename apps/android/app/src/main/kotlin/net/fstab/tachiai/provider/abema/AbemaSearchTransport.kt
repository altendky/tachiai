package net.fstab.tachiai.provider.abema

import java.util.Collections
import net.fstab.tachiai.core.AbemaIntent
import net.fstab.tachiai.core.AbemaRequest
import net.fstab.tachiai.core.abemaSearchIntent
import net.fstab.tachiai.core.abemaSeriesParent
import net.fstab.tachiai.presentation.ProviderId
import net.fstab.tachiai.presentation.coreKey
import net.fstab.tachiai.provider.catalog.*

// Local admission bounds, not provider maxima or a completeness promise.
internal val ABEMA_SEARCH_PROJECTION_BYTES = ABEMA_DISCOVERY_LIMITS.searchProjectionBytes
internal val ABEMA_SEARCH_MAX_OFFSET = ABEMA_DISCOVERY_LIMITS.searchMaxOffset
internal val ABEMA_SEARCH_MAX_TOTAL = ABEMA_DISCOVERY_LIMITS.searchMaxTotal.toInt()
internal val ABEMA_SEARCH_MAX_DETAIL_CALLS = ABEMA_DISCOVERY_LIMITS.searchDetailCalls
internal val ABEMA_SEARCH_MODULE_IDS = ABEMA_DISCOVERY_LIMITS.searchModules.toSet()

internal class AbemaSearchRequest(val query: String, val moduleId: String? = null, val offset: Int = 0) {
    init {
        require(safeAbemaSeriesText(query, 160))
        require(moduleId == null && offset == 0 || moduleId in ABEMA_SEARCH_MODULE_IDS &&
            offset in 0..ABEMA_SEARCH_MAX_OFFSET && offset % 20 == 0)
    }
    // The shared core's search request (#1300).
    fun url(): String = abemaUrl(AbemaRequest.Search(query, moduleId, offset))
    override fun toString() = "AbemaSearchRequest(redacted)"
}

// What a search hit is listed as, its identity checked per kind: the shared
// core's rule (#991).
internal fun abemaSearchResource(kind: String, identity: String): CatalogResource? = runCatching {
    val intent = when (abemaSearchIntent(kind, identity) ?: return null) {
        AbemaIntent.VIDEO -> CatalogIntent.VIDEO
        AbemaIntent.COLLECTION -> CatalogIntent.COLLECTION
        AbemaIntent.BROADCAST -> CatalogIntent.BROADCAST
    }
    CatalogResource(ProviderId("abema"), kind, identity, intent)
}.getOrNull()

// A saved season's series and season IDs (the shared core's rule).
internal fun abemaSeasonParent(resource: CatalogResource): Pair<String, String>? {
    if (resource.kind != "season") return null
    val parent = abemaSeriesParent(resource.coreKey()) ?: return null
    return parent.seasonId?.let { parent.seriesId to it }
}

internal class AbemaSearchModule(val id: String, val title: String, val total: Int, entries: List<CatalogEntry>) {
    val entries: List<CatalogEntry> = Collections.unmodifiableList(entries.toList())
    init {
        require(id in ABEMA_SEARCH_MODULE_IDS && safeAbemaSeriesText(title, 64))
        require(total in 0..ABEMA_SEARCH_MAX_TOTAL && total >= entries.size && entries.size <= 20)
        require(entries.map { it.resource }.distinct().size == entries.size)
        require(entries.all { abemaSearchResource(it.resource.kind, it.resource.identity) == it.resource &&
            safeAbemaSeriesText(it.title, 160) && it.availability == CatalogAvailability.UNKNOWN && it.scheduledStartEpochMs == null })
    }
    override fun toString() = "AbemaSearchModule(redacted)"
}
internal class AbemaSearchReply(val request: AbemaSearchRequest, modules: List<AbemaSearchModule>) {
    val modules: List<AbemaSearchModule> = Collections.unmodifiableList(modules.toList())
    init {
        require(modules.size <= ABEMA_SEARCH_MODULE_IDS.size && modules.map { it.id }.distinct().size == modules.size)
        if (request.moduleId == null) require(modules.all { it.entries.size <= 8 })
        else require(modules.size == 1 && modules.single().id == request.moduleId)
        require(modules.flatMap { it.entries }.groupBy { it.resource }.values.all { rows -> rows.map { it.title }.distinct().size == 1 })
    }
    override fun toString() = "AbemaSearchReply(redacted)"
}
internal interface AbemaSearchTransport : AutoCloseable {
    fun fetch(request: AbemaSearchRequest): CatalogResult<AbemaSearchReply>
    fun cancelActiveRequest()
}
