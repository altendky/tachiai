package net.fstab.tachiai.provider.abema

import net.fstab.tachiai.core.AbemaSearchModuleProjection
import net.fstab.tachiai.core.abemaSearchProjection
import net.fstab.tachiai.provider.catalog.CatalogEntry

// Normalized public metadata only, as it crosses the private IPC. The
// projection's shape and bounds are read by the shared core (#991), and the
// catalog checks here apply its identity, title and paging rules (#1554).
internal fun decodeAbemaSearchProjection(text: String, request: AbemaSearchRequest): AbemaSearchReply? = runCatching {
    abemaSearchReply(checkNotNull(abemaSearchProjection(text, request.moduleId != null)), request)
}.getOrNull()

// The core's result groups (its projection or the answer it read, #1300) as a reply.
internal fun abemaSearchReply(modules: List<AbemaSearchModuleProjection>, request: AbemaSearchRequest) =
    AbemaSearchReply(request, modules.map { module ->
        AbemaSearchModule(module.id, module.title, module.total, module.entries.map { entry ->
            CatalogEntry(checkNotNull(abemaSearchResource(entry.kind, entry.id)), entry.title)
        })
    })
