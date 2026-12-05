package net.fstab.tachiai.provider.abema

import net.fstab.tachiai.core.abemaSearchProjection
import net.fstab.tachiai.provider.catalog.CatalogEntry

// Normalized public metadata only. Raw provider JSON is checked inside the
// isolated metadata runtime; the projection's shape and bounds are read by the
// shared core (#991), and the catalog checks stay here.
internal fun decodeAbemaSearchProjection(text: String, request: AbemaSearchRequest): AbemaSearchReply? = runCatching {
    val modules = checkNotNull(abemaSearchProjection(text, request.moduleId != null))
    AbemaSearchReply(request, modules.map { module ->
        AbemaSearchModule(module.id, module.title, module.total, module.entries.map { entry ->
            CatalogEntry(checkNotNull(abemaSearchResource(entry.kind, entry.id)), entry.title)
        })
    })
}.getOrNull()
