package net.fstab.tachiai.feature.connections

import net.fstab.tachiai.core.CatalogPageFailure
import net.fstab.tachiai.core.CatalogPageState
import net.fstab.tachiai.core.CatalogPageTail
import net.fstab.tachiai.core.CatalogResourceKey
import net.fstab.tachiai.core.catalogLimits
import net.fstab.tachiai.core.catalogPageTail
import net.fstab.tachiai.provider.catalog.CatalogAccess
import net.fstab.tachiai.provider.catalog.CatalogEntry
import net.fstab.tachiai.provider.catalog.CatalogFailure

// Find streams' limits and the shown listing's end come from the shared core
// (#991); its session (#1555) keeps the listings and their pages.
private val limits = catalogLimits()
internal val MAX_DISCOVERY_RESULTS = limits.maxResults
internal val MAX_DISCOVERY_PARENTS = limits.maxChildLists
internal val MAX_DISCOVERY_TABS = limits.maxRetainedTabs
internal val DISCOVERY_NEAR_END_ENTRIES = limits.nearEndEntries
internal val DISCOVERY_SEARCH_UNITS = limits.searchUnits
internal val DISCOVERY_RETRY_TICK_MS = limits.retryTickMs

private fun CatalogEntry.pageKey() = resource.run { CatalogResourceKey(providerId.value, kind, identity, intent.name) }
internal fun List<CatalogEntry>.pageKeys() = map { it.pageKey() }

internal fun catalogPageState(entries: List<CatalogEntry>, nextCursor: String?, truncated: Boolean,
    pageRequest: String? = null, pageFailure: CatalogPageFailure? = null) =
    CatalogPageState(entries.pageKeys(), nextCursor, truncated, null, pageRequest, pageFailure)

// The shown listing's paging, and what its end shows.
internal fun StreamManagementState.paging() =
    catalogPageState(entries, nextCursor, resultsTruncated, pageRequest, pageFailure)
internal fun StreamManagementState.pageTail(): CatalogPageTail = catalogPageTail(paging())

internal fun CatalogAccess.core() = when (this) {
    CatalogAccess.AVAILABLE -> net.fstab.tachiai.core.CatalogAccess.AVAILABLE
    CatalogAccess.AUTHORIZATION_REQUIRED -> net.fstab.tachiai.core.CatalogAccess.AUTHORIZATION_REQUIRED
    CatalogAccess.RECONNECT_REQUIRED -> net.fstab.tachiai.core.CatalogAccess.RECONNECT_REQUIRED
    CatalogAccess.SCOPE_REQUIRED -> net.fstab.tachiai.core.CatalogAccess.SCOPE_REQUIRED
    CatalogAccess.UNSUPPORTED -> net.fstab.tachiai.core.CatalogAccess.UNSUPPORTED
    CatalogAccess.NOT_VERIFIED -> net.fstab.tachiai.core.CatalogAccess.NOT_VERIFIED
}

internal fun CatalogFailure.page() = when (this) {
    CatalogFailure.ACCESS_REQUIRED -> CatalogPageFailure.ACCESS_REQUIRED
    CatalogFailure.UNSUPPORTED -> CatalogPageFailure.UNSUPPORTED
    CatalogFailure.NOT_VERIFIED -> CatalogPageFailure.NOT_VERIFIED
    CatalogFailure.NOT_FOUND -> CatalogPageFailure.NOT_FOUND
    CatalogFailure.RATE_LIMITED -> CatalogPageFailure.RATE_LIMITED
    CatalogFailure.TEMPORARY -> CatalogPageFailure.TEMPORARY
    CatalogFailure.INVALID_INPUT -> CatalogPageFailure.INVALID_INPUT
}
