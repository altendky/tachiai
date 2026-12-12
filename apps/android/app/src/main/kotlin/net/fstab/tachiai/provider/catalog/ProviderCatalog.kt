package net.fstab.tachiai.provider.catalog

import net.fstab.tachiai.core.CatalogPageFailure
import net.fstab.tachiai.core.SettingsLine
import net.fstab.tachiai.core.catalogChildGroupIdValid
import net.fstab.tachiai.core.catalogCollectionIdValid
import net.fstab.tachiai.core.catalogCursorValid
import net.fstab.tachiai.core.catalogDuration
import net.fstab.tachiai.core.catalogDurationText
import net.fstab.tachiai.core.catalogLimits
import net.fstab.tachiai.core.render
import net.fstab.tachiai.core.settingsText
import net.fstab.tachiai.model.isResourceIdentity
import net.fstab.tachiai.model.isResourceKind
import net.fstab.tachiai.presentation.MAX_SCHEDULED_START_EPOCH_MS
import net.fstab.tachiai.presentation.MODEL_LIMITS
import net.fstab.tachiai.presentation.ProviderId
import net.fstab.tachiai.presentation.validModelText
import net.fstab.tachiai.presentation.validProviderInstanceId
import net.fstab.tachiai.platform.network.ProviderTransportEvidence

// Public identity only. Adapters normalize URLs into these bounded identifiers;
// grants, signed media URLs and account/session objects never enter this model.
internal enum class CatalogIntent { CHANNEL, BROADCAST, VIDEO, COLLECTION }
internal enum class CatalogAvailability { UNKNOWN, UPCOMING, LIVE, OFFLINE, AVAILABLE, EXPIRED, UNAVAILABLE }
internal enum class CatalogAccess { AVAILABLE, AUTHORIZATION_REQUIRED, RECONNECT_REQUIRED, SCOPE_REQUIRED, UNSUPPORTED, NOT_VERIFIED }

internal data class CatalogResource(
    val providerId: ProviderId,
    val kind: String,
    val identity: String,
    val intent: CatalogIntent,
) {
    // The model's provider ID, kind and identity checks (#1500).
    init {
        require(isResourceKind(providerId.value))
        require(isResourceKind(kind))
        require(isResourceIdentity(identity))
    }
}

internal data class CatalogEntry(
    val resource: CatalogResource,
    val title: String,
    val availability: CatalogAvailability = CatalogAvailability.UNKNOWN,
    val scheduledStartEpochMs: Long? = null,
    // Display length only (#608), from provider metadata already fetched;
    // never used for playback, alignment or seeking. Unknown stays null.
    val durationSeconds: Long? = null,
) {
    init {
        require(validModelText(title, MODEL_LIMITS.maxStreamTitle))
        require(scheduledStartEpochMs == null || scheduledStartEpochMs >= 0)
        require(durationSeconds == null || durationSeconds in 1..MAX_CATALOG_DURATION_SECONDS)
    }
}

internal val MAX_CATALOG_PAGE_ENTRIES = catalogLimits().maxResults + 1
// Collections, child-list kinds or child groups a catalog names (the shared core's).
private val MAX_CATALOG_COLLECTIONS = catalogLimits().maxCollections
private val MAX_CATALOG_SEARCH_UNITS = catalogLimits().searchUnits

// A week bounds every listed item; longer values are not display metadata.
internal val MAX_CATALOG_DURATION_SECONDS: Long = MODEL_LIMITS.maxCatalogDurationSeconds
// Broadcasts per ProviderCatalog.replayLengths call: one listing page (the
// shared core's request size).
internal val REPLAY_LENGTH_LIMIT = REPLAY_LENGTH_LIMITS.requestSize

// `1h 58m`, `45m`, or `40s` under a minute; minutes round to the nearest.
// The shared core's rule and English (conformance/catalog/duration.json).
internal fun formatCatalogDuration(seconds: Long): String =
    catalogDurationText(requireNotNull(catalogDuration(seconds))).render()

internal data class CatalogCollection(val id: String, val title: String, val access: CatalogAccess) {
    init {
        require(catalogCollectionIdValid(id))
        require(validModelText(title, MODEL_LIMITS.maxCatalogLabel))
    }
}

// A provider declares the exact resource kinds it can browse. An aggregate
// children capability alone never promises support for every channel or list.
internal data class CatalogChildrenCapability(
    val kind: String,
    val intent: CatalogIntent,
    val access: CatalogAccess,
    val actionLabel: String,
    val headingPrefix: String,
) {
    init {
        require(isResourceKind(kind))
        require(intent in setOf(CatalogIntent.CHANNEL, CatalogIntent.COLLECTION))
        for (label in listOf(actionLabel, headingPrefix)) require(validModelText(label, MODEL_LIMITS.maxCatalogLabel))
    }
}

internal data class CatalogCapabilities(
    val browse: CatalogAccess = CatalogAccess.UNSUPPORTED,
    val search: CatalogAccess = CatalogAccess.UNSUPPORTED,
    val lookup: CatalogAccess = CatalogAccess.UNSUPPORTED,
    val children: CatalogAccess = CatalogAccess.UNSUPPORTED,
    val refresh: CatalogAccess = CatalogAccess.UNSUPPORTED,
    val playback: CatalogAccess = CatalogAccess.UNSUPPORTED,
    val collections: List<CatalogCollection> = emptyList(),
    val browseTitle: String = settingsText(SettingsLine.BrowseAll).render(),
    val initialCollectionId: String? = null,
    val childCapabilities: List<CatalogChildrenCapability> = emptyList(),
) {
    init {
        require(collections.size <= MAX_CATALOG_COLLECTIONS && collections.map { it.id }.distinct().size == collections.size)
        require(childCapabilities.size <= MAX_CATALOG_COLLECTIONS && childCapabilities.map { it.kind to it.intent }.distinct().size == childCapabilities.size)
        require(validModelText(browseTitle, MODEL_LIMITS.maxCatalogLabel))
        require(initialCollectionId == null || collections.any { it.id == initialCollectionId })
    }

    fun childrenFor(resource: CatalogResource, providerId: ProviderId): CatalogChildrenCapability? {
        if (resource.providerId != providerId) return null
        val capability = childCapabilities.singleOrNull { it.kind == resource.kind && it.intent == resource.intent } ?: return null
        // A current aggregate denial overrides any retained per-kind support.
        return if (children == CatalogAccess.AVAILABLE) capability else capability.copy(access = children)
    }
}

// Cursors are transient and adapter-owned. Never serialize them as item IDs or
// diagnostics; adapters must bind them to query/account/session revision.
// newest asks for a parent's children in the provider's own newest-first order.
// group selects one of the parent's provider-defined child groups (tabs) that a
// previous page listed; null asks for the provider's default (first) group.
internal data class CatalogQuery(val collectionId: String? = null, val search: String? = null,
    val cursor: String? = null, val parent: CatalogResource? = null, val newest: Boolean = false,
    val group: String? = null) {
    init {
        require(collectionId == null || parent == null)
        require(!newest || parent != null)
        require(group == null || parent != null && validCatalogChildGroupId(group))
        require(collectionId == null || catalogCollectionIdValid(collectionId))
        require(search == null || search.length in 1..MAX_CATALOG_SEARCH_UNITS && search.none { it.isISOControl() })
        require(cursor == null || catalogCursorValid(cursor))
    }
}
internal fun validCatalogChildGroupId(id: String) = catalogChildGroupIdValid(id)
// A parent's child group as the provider names it, in the provider's order.
internal data class CatalogChildGroup(val id: String, val title: String) {
    init {
        require(validCatalogChildGroupId(id))
        require(validModelText(title, MODEL_LIMITS.maxCatalogLabel))
    }
}
// groups/group describe a children page's provider groups and which one it
// lists; both stay empty/null for parents without groups. A listing read whole
// (Twitch Following) is one page: up to the result limit and one more entry,
// which the listing withholds as truncated.
internal data class CatalogPage(val entries: List<CatalogEntry>, val nextCursor: String? = null,
    val groups: List<CatalogChildGroup> = emptyList(), val group: String? = null) {
    init {
        require(entries.size <= MAX_CATALOG_PAGE_ENTRIES); CatalogQuery(cursor = nextCursor)
        require(groups.size <= MAX_CATALOG_COLLECTIONS && groups.map { it.id }.distinct().size == groups.size)
        require(group == null || groups.any { it.id == group })
    }
}
internal enum class CatalogFailure { ACCESS_REQUIRED, UNSUPPORTED, NOT_VERIFIED, NOT_FOUND, RATE_LIMITED, TEMPORARY, INVALID_INPUT }
// A failure the shared core decided (#991).
internal fun CatalogPageFailure.catalog(): CatalogFailure = when (this) {
    CatalogPageFailure.ACCESS_REQUIRED -> CatalogFailure.ACCESS_REQUIRED
    CatalogPageFailure.UNSUPPORTED -> CatalogFailure.UNSUPPORTED
    CatalogPageFailure.NOT_VERIFIED -> CatalogFailure.NOT_VERIFIED
    CatalogPageFailure.NOT_FOUND -> CatalogFailure.NOT_FOUND
    CatalogPageFailure.RATE_LIMITED -> CatalogFailure.RATE_LIMITED
    CatalogPageFailure.TEMPORARY -> CatalogFailure.TEMPORARY
    CatalogPageFailure.INVALID_INPUT -> CatalogFailure.INVALID_INPUT
}
internal sealed interface CatalogResult<out T> {
    data class Value<T>(val value: T) : CatalogResult<T>
    data class Failure(val reason: CatalogFailure, val retryAtEpochMs: Long? = null) : CatalogResult<Nothing> {
        init { require(retryAtEpochMs == null || reason == CatalogFailure.RATE_LIMITED && retryAtEpochMs >= 0) }
        // #271: a temporary failure's transport evidence, when its request
        // failed before the provider answered. Classification input only; it
        // takes no part in equality and carries no exception or URL.
        var transport: ProviderTransportEvidence? = null
            private set
        constructor(reason: CatalogFailure, retryAtEpochMs: Long?, transport: ProviderTransportEvidence?) :
            this(reason, retryAtEpochMs) {
            require(transport == null || reason == CatalogFailure.TEMPORARY)
            this.transport = transport
        }
    }
}

// Successful resolution retains exact public identity; provider session factories
// prepare it behind the existing native/browser contracts. A collection does not
// become an arbitrary playable child, and catalog access never implies entitlement.
internal data class CatalogPlaybackResource(val resource: CatalogResource) {
    init { require(resource.intent != CatalogIntent.COLLECTION) }
}

// A channel's scheduled program now and the next one (#560), from provider
// schedule metadata. Display text only: never playback, alignment, seeking or
// proof that the channel is live. Either may be unknown.
internal data class CatalogScheduledProgram(val title: String, val startEpochMs: Long, val endEpochMs: Long) {
    init {
        require(validModelText(title, MODEL_LIMITS.maxStreamTitle))
        require(startEpochMs in 1..MAX_SCHEDULED_START_EPOCH_MS && endEpochMs > startEpochMs &&
            endEpochMs - startEpochMs <= MAX_CATALOG_DURATION_SECONDS * 1000)
    }
    override fun toString() = "CatalogScheduledProgram(redacted)"
}
internal data class CatalogAiring(val current: CatalogScheduledProgram? = null, val next: CatalogScheduledProgram? = null) {
    init { require(current == null || next == null || next.startEpochMs > current.startEpochMs) }
}

// Bound to one instance by construction. Implementations own its selected-route
// transport and account lifecycle. Calls run on a worker, not the UI thread.
internal interface ProviderCatalog : AutoCloseable {
    val providerId: ProviderId
    val instanceId: String
    fun capabilities(): CatalogCapabilities
    fun browse(query: CatalogQuery): CatalogResult<CatalogPage>
    fun lookup(input: String): CatalogResult<CatalogEntry>
    fun refresh(resource: CatalogResource): CatalogResult<CatalogEntry>
    fun resolve(resource: CatalogResource): CatalogResult<CatalogPlaybackResource>
    // Optional: a channel's scheduled program around nowEpochMs (#560).
    fun airing(resource: CatalogResource, nowEpochMs: Long): CatalogResult<CatalogAiring> =
        CatalogResult.Failure(CatalogFailure.UNSUPPORTED)
    // Optional (#672): the actual length, in seconds, of listed broadcasts whose
    // listed duration is only their scheduled span. Display only, like
    // durationSeconds. A resource without a known length is omitted; at most
    // REPLAY_LENGTH_LIMIT per call. canContinue false before the provider is
    // asked, or cancelReplayLengths, ends the call early.
    fun replayLengths(resources: List<CatalogResource>, canContinue: () -> Boolean = { true }): CatalogResult<Map<CatalogResource, Long>> =
        CatalogResult.Failure(CatalogFailure.UNSUPPORTED)
    // Thread-safe: ends a running replayLengths call early, so a listing can proceed.
    fun cancelReplayLengths() {}
    // Optional (#1223), for the picker's live status: which of these
    // broadcaster IDs (1 to 100) are live now, and a saved login alias's
    // broadcaster ID (null when the provider has no such user).
    fun liveIds(ids: List<String>): CatalogResult<Set<String>> = CatalogResult.Failure(CatalogFailure.UNSUPPORTED)
    fun liveLogin(login: String): CatalogResult<String?> = CatalogResult.Failure(CatalogFailure.UNSUPPORTED)
    override fun close() {}
}

internal class ProviderCatalogRegistry(factories: Map<ProviderId, (String) -> ProviderCatalog>) {
    private val factories = factories.toMap()
    fun create(providerId: ProviderId, instanceId: String): ProviderCatalog? {
        require(validProviderInstanceId(instanceId))
        val catalog = factories[providerId]?.invoke(instanceId) ?: return null
        check(catalog.providerId == providerId && catalog.instanceId == instanceId)
        return catalog
    }
}
