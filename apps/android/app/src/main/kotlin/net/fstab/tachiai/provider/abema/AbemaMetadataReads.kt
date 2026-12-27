package net.fstab.tachiai.provider.abema

import net.fstab.tachiai.core.AbemaSeriesContentKind
import net.fstab.tachiai.core.AbemaSeriesContents
import net.fstab.tachiai.core.AbemaSeriesStructure
import net.fstab.tachiai.core.abemaProgramMetadata
import net.fstab.tachiai.core.abemaRefreshedUnread
import net.fstab.tachiai.core.abemaSearchModules
import net.fstab.tachiai.core.abemaSlotMetadata
import net.fstab.tachiai.core.abemaTimetable
import net.fstab.tachiai.presentation.ProviderId
import net.fstab.tachiai.provider.catalog.*

// The metadata runtime's answers, read by the shared core (#1300). The page
// only fetches; each body comes back here and the core parses it, as on the
// web and desktop. Each read is null when the core refuses the answer.

internal fun abemaEpisodeRead(text: String, episodeId: String): CatalogEntry? = runCatching {
    val metadata = abemaProgramMetadata(text, episodeId)
    check(AbemaMetadataRuntimePolicy.validEpisodeId(episodeId) && safeAbemaSeriesText(metadata.title))
    CatalogEntry(CatalogResource(ProviderId("abema"), "episode", episodeId, CatalogIntent.VIDEO), metadata.title,
        durationSeconds = metadata.durationSeconds, unread = abemaRefreshedUnread(metadata))
}.getOrNull()

internal fun abemaSlotRead(text: String, slot: AbemaSlotRequest): CatalogEntry? = runCatching {
    val metadata = abemaSlotMetadata(text, slot.channelId, slot.slotId)
    check(safeAbemaSeriesText(metadata.title))
    CatalogEntry(slot.resource, metadata.title, durationSeconds = metadata.durationSeconds, unread = abemaRefreshedUnread(metadata))
}.getOrNull()

internal fun abemaScheduleRead(text: String, request: AbemaScheduleRequest): AbemaScheduleSnapshot? = runCatching {
    abemaScheduleSnapshot(abemaTimetable(text, request.channelId), request)
}.getOrNull()

internal fun abemaSearchRead(text: String, request: AbemaSearchRequest): AbemaSearchReply? = runCatching {
    abemaSearchReply(abemaSearchModules(text, request.moduleId), request)
}.getOrNull()

// A series page from its chain's answers: the structure and sections on a
// first page (null on a continuation), then the group's contents (null when
// it lists no viewing types). The page's projection keeps the runtime's
// 32 KiB bound, which its IPC also holds.
internal fun abemaSeriesPage(request: AbemaSeriesPageRequest, structure: AbemaSeriesStructure?, viewingTypes: List<Int>,
    contents: AbemaSeriesContents?): AbemaSeriesPage? = runCatching {
    val entries = contents?.items.orEmpty().map { item ->
        val resource = if (item.kind == AbemaSeriesContentKind.SLOT) AbemaSlotRequest(checkNotNull(item.channelId), item.id).resource
            else CatalogResource(ProviderId("abema"), "episode", item.id, CatalogIntent.VIDEO)
        CatalogEntry(resource, item.title, durationSeconds = item.durationSeconds)
    }
    val page = AbemaSeriesPage(request.seriesId, if (structure != null) structure.seasonId else request.seasonId,
        structure?.seasonName, structure?.groups?.map { AbemaSeriesGroup(it.id, it.name) },
        if (structure != null) structure.groupId else request.groupId, viewingTypes, entries, contents?.more ?: false)
    page.takeIf { it.answers(request) && AbemaSeriesMetadataIpc.projection(it).toByteArray(Charsets.UTF_8).size <= 32768 }
}.getOrNull()
