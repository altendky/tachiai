package net.fstab.tachiai.provider.abema

import net.fstab.tachiai.core.abemaSeriesProjection
import net.fstab.tachiai.presentation.ProviderId
import net.fstab.tachiai.provider.catalog.*

// Strict normalized projection, not a raw provider DTO. JS validates each full
// contentlist document before discarding all unrelated metadata/source fields.
// The shared core reads the projection (#991); the page checks here apply
// its identity, title and paging rules (#1554).
internal fun decodeAbemaSeriesProjection(text: String, request: AbemaSeriesPageRequest): AbemaSeriesPage? = try {
    abemaSeriesProjection(text)?.let { value ->
        AbemaSeriesPage(value.seriesId, value.seasonId, value.seasonName, value.groups?.map { AbemaSeriesGroup(it.id, it.name) },
            value.groupId, value.viewingTypes, value.entries.map { entry ->
                val resource = entry.channelId?.let { AbemaSlotRequest(it, entry.id).resource }
                    ?: CatalogResource(ProviderId("abema"), "episode", entry.id, CatalogIntent.VIDEO)
                CatalogEntry(resource, entry.title, durationSeconds = entry.durationSeconds)
            }, value.more).takeIf { it.answers(request) }
    }
} catch (_: Throwable) { null }
