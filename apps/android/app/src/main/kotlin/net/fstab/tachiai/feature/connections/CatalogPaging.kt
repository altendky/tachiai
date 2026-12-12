package net.fstab.tachiai.feature.connections

import net.fstab.tachiai.core.CatalogEntrySource
import net.fstab.tachiai.core.CatalogListingKind
import net.fstab.tachiai.core.CatalogNavigationApplied
import net.fstab.tachiai.core.CatalogNavigationEvent
import net.fstab.tachiai.core.CatalogNavigationState
import net.fstab.tachiai.core.CatalogPageEvent
import net.fstab.tachiai.core.CatalogPageFailure
import net.fstab.tachiai.core.CatalogPageOutcome
import net.fstab.tachiai.core.CatalogPageState
import net.fstab.tachiai.core.CatalogPageTail
import net.fstab.tachiai.core.CatalogResourceKey
import net.fstab.tachiai.core.CatalogShownListing
import net.fstab.tachiai.core.catalogLimits
import net.fstab.tachiai.core.catalogListingKind
import net.fstab.tachiai.core.catalogNavigationApply
import net.fstab.tachiai.core.catalogPageApply
import net.fstab.tachiai.core.catalogPageTail
import net.fstab.tachiai.provider.catalog.CatalogAccess
import net.fstab.tachiai.provider.catalog.CatalogEntry
import net.fstab.tachiai.provider.catalog.CatalogFailure
import net.fstab.tachiai.provider.catalog.CatalogQuery

// Find streams' paging and navigation rules come from the shared core
// (#991): the 500-result rule, deduplication by full resource identity, the
// continuation guards, which failures clear discovery, the child-list depth,
// the kept tab listings and when the next page is read as the user nears the
// end (#1179). The controller keeps the entries and frames.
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
// The core's paging for the shown listing; its entries are the host's.
internal fun StreamManagementState.withPaging(paging: CatalogPageState) = copy(nextCursor = paging.nextCursor,
    resultsTruncated = paging.truncated, pageRequest = paging.requested, pageFailure = paging.failed)

internal fun catalogPage(state: CatalogPageState?, event: CatalogPageEvent): Pair<CatalogPageState, CatalogPageOutcome> =
    catalogPageApply(state, listOf(event)).let { it.state to it.outcomes.single() }

// The listed entries, from the list before the event and the event's page.
internal fun List<CatalogEntrySource>.resolve(previous: List<CatalogEntry>, page: List<CatalogEntry>) = map {
    when (it) {
        is CatalogEntrySource.Previous -> previous[it.index]
        is CatalogEntrySource.Page -> page[it.index]
    }
}

internal fun CatalogAccess.core() = when (this) {
    CatalogAccess.AVAILABLE -> net.fstab.tachiai.core.CatalogAccess.AVAILABLE
    CatalogAccess.AUTHORIZATION_REQUIRED -> net.fstab.tachiai.core.CatalogAccess.AUTHORIZATION_REQUIRED
    CatalogAccess.RECONNECT_REQUIRED -> net.fstab.tachiai.core.CatalogAccess.RECONNECT_REQUIRED
    CatalogAccess.SCOPE_REQUIRED -> net.fstab.tachiai.core.CatalogAccess.SCOPE_REQUIRED
    CatalogAccess.UNSUPPORTED -> net.fstab.tachiai.core.CatalogAccess.UNSUPPORTED
    CatalogAccess.NOT_VERIFIED -> net.fstab.tachiai.core.CatalogAccess.NOT_VERIFIED
}

internal fun net.fstab.tachiai.core.CatalogAccess.android() = when (this) {
    net.fstab.tachiai.core.CatalogAccess.AVAILABLE -> CatalogAccess.AVAILABLE
    net.fstab.tachiai.core.CatalogAccess.AUTHORIZATION_REQUIRED -> CatalogAccess.AUTHORIZATION_REQUIRED
    net.fstab.tachiai.core.CatalogAccess.RECONNECT_REQUIRED -> CatalogAccess.RECONNECT_REQUIRED
    net.fstab.tachiai.core.CatalogAccess.SCOPE_REQUIRED -> CatalogAccess.SCOPE_REQUIRED
    net.fstab.tachiai.core.CatalogAccess.UNSUPPORTED -> CatalogAccess.UNSUPPORTED
    net.fstab.tachiai.core.CatalogAccess.NOT_VERIFIED -> CatalogAccess.NOT_VERIFIED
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

// Whether a failed request clears discovery: lost access, or a refused
// continuation of the shown listing (`cursor`). During a rebuild (`paging`
// holds it) only lost access does.
internal fun catalogFailureClears(failure: CatalogFailure, cursor: String? = null, paging: CatalogPageState? = null) =
    catalogPage(paging, CatalogPageEvent.Failed(failure.page(), cursor)).second == CatalogPageOutcome.Cleared

internal fun catalogListingKind(query: CatalogQuery, lookup: String?): CatalogListingKind =
    catalogListingKind(query.parent != null, lookup != null, query.search != null)

internal fun catalogNavigation(childLists: Int, tabs: Collection<String>, event: CatalogNavigationEvent): CatalogNavigationApplied =
    catalogNavigationApply(CatalogNavigationState(childLists, tabs.toList()), listOf(event))

internal fun catalogShownListing(tab: String?, query: CatalogQuery, lookup: String?, loading: Boolean, hasEntries: Boolean,
    root: CatalogListingKind?) = CatalogShownListing(tab, catalogListingKind(query, lookup), loading, hasEntries, root)
