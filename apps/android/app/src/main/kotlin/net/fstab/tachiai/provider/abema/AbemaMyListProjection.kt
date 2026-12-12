package net.fstab.tachiai.provider.abema

import java.nio.charset.CharacterCodingException
import net.fstab.tachiai.core.AbemaCollection
import net.fstab.tachiai.core.AbemaCollectionEntry
import net.fstab.tachiai.core.AbemaCollectionPage
import net.fstab.tachiai.core.AbemaIntent
import net.fstab.tachiai.core.AbemaJsonCheck
import net.fstab.tachiai.core.AbemaResponseException
import net.fstab.tachiai.core.abemaCollectionEntriesValid
import net.fstab.tachiai.core.abemaCollectionTitleValid
import net.fstab.tachiai.core.abemaHistory
import net.fstab.tachiai.core.abemaJsonCheck
import net.fstab.tachiai.core.abemaMyList
import net.fstab.tachiai.presentation.ProviderId
import net.fstab.tachiai.provider.catalog.*

// The shared core reads My List and History pages (#991). References join
// their dataset rows by type and exact ID; a missing join is a failed page,
// never a guessed title, alias or an apparently successful empty account
// collection. Progress, viewing time, completion, status and entitlement are
// never read. A refusal carries nothing from the body.
internal fun parseAbemaMyListResponse(body: String): AbemaMyListPage =
    collectionPage(AbemaCollectionKind.MY_LIST) { abemaMyList(body) }

// History references join timeshifts, VODs and live events by type and sourceId.
internal fun parseAbemaHistoryResponse(body: String): AbemaMyListPage =
    collectionPage(AbemaCollectionKind.HISTORY) { abemaHistory(body) }

private fun collectionPage(kind: AbemaCollectionKind, parse: () -> AbemaCollectionPage): AbemaMyListPage {
    // A body with an unpaired surrogate cannot reach the core; it is malformed.
    val page = try { parse() } catch (error: AbemaResponseException) {
        throw AbemaCollectionException(when (error) {
            is AbemaResponseException.ResponseLimit -> AbemaCollectionFailure.RESPONSE_LIMIT
            is AbemaResponseException.InvalidResponse -> AbemaCollectionFailure.INVALID_RESPONSE
        })
    } catch (_: CharacterCodingException) { throw AbemaCollectionException(AbemaCollectionFailure.INVALID_RESPONSE) }
    val entries = page.entries.map {
        val intent = when (it.intent) {
            AbemaIntent.VIDEO -> CatalogIntent.VIDEO
            AbemaIntent.COLLECTION -> CatalogIntent.COLLECTION
            AbemaIntent.BROADCAST -> CatalogIntent.BROADCAST
        }
        CatalogEntry(CatalogResource(ProviderId("abema"), it.kind, it.identity, intent), it.title, CatalogAvailability.UNKNOWN)
    }
    return AbemaMyListPage(entries, page.next, kind)
}

// The core's title rule. A string with an unpaired surrogate cannot reach the
// core and is not a title.
internal fun safeMyListTitle(value: String): Boolean =
    try { abemaCollectionTitleValid(value) } catch (_: CharacterCodingException) { false }

// Whether a page of `kind` may be shown (#1494): public ABEMA entries with
// unknown availability and no schedule, which the core's page rule admits
// (kinds, identities, titles, at most 20 and none repeated).
internal fun validAbemaCollectionPage(kind: AbemaCollectionKind, entries: List<CatalogEntry>): Boolean {
    val values = entries.map { entry ->
        val resource = entry.resource
        if (resource.providerId != ProviderId("abema") || entry.availability != CatalogAvailability.UNKNOWN ||
            entry.scheduledStartEpochMs != null) return false
        val intent = when (resource.intent) {
            CatalogIntent.VIDEO -> AbemaIntent.VIDEO
            CatalogIntent.COLLECTION -> AbemaIntent.COLLECTION
            CatalogIntent.BROADCAST -> AbemaIntent.BROADCAST
            CatalogIntent.CHANNEL -> return false
        }
        AbemaCollectionEntry(resource.kind, resource.identity, intent, entry.title)
    }
    val collection = when (kind) {
        AbemaCollectionKind.MY_LIST -> AbemaCollection.MY_LIST
        AbemaCollectionKind.HISTORY -> AbemaCollection.HISTORY
    }
    // A string with an unpaired surrogate cannot reach the core and is not a title.
    return try { abemaCollectionEntriesValid(collection, values) } catch (_: CharacterCodingException) { false }
}

// The core's strict JSON check, before the platform decoder reads app-owned
// JSON: no relaxed syntax, repeated key or unpaired surrogate escape, and
// bounded nesting and values before that decoder's recursion.
internal fun checkAbemaCollectionJson(body: String) {
    val outcome = try { abemaJsonCheck(body) } catch (_: CharacterCodingException) { AbemaJsonCheck.INVALID_RESPONSE }
    when (outcome) {
        AbemaJsonCheck.ACCEPTED -> Unit
        AbemaJsonCheck.INVALID_RESPONSE -> throw AbemaCollectionException(AbemaCollectionFailure.INVALID_RESPONSE)
        AbemaJsonCheck.RESPONSE_LIMIT -> throw AbemaCollectionException(AbemaCollectionFailure.RESPONSE_LIMIT)
    }
}
