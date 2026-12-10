package net.fstab.tachiai.provider.catalog

import net.fstab.tachiai.core.CatalogLabels
import net.fstab.tachiai.core.abemaCatalogLabels
import net.fstab.tachiai.core.twitchCatalogLabels
import net.fstab.tachiai.core.CatalogAccess as CoreCatalogAccess

// Find streams' tabs and child lists with the shared core's labels (#1382),
// the same on every platform. Each catalog keeps its own access.
internal val ABEMA_CATALOG_LABELS: CatalogLabels = abemaCatalogLabels()
internal val TWITCH_CATALOG_LABELS: CatalogLabels = twitchCatalogLabels()

// A collection tab's title.
internal fun CatalogLabels.title(collectionId: String) = collections.single { it.id == collectionId }.title

internal fun CatalogLabels.collection(id: String, access: CatalogAccess) = CatalogCollection(id, title(id), access)

// The child list of resources of `kind`, with `access`.
internal fun CatalogLabels.children(kind: String, access: CatalogAccess) = children.single { it.kind == kind }.let {
    CatalogChildrenCapability(it.kind, CatalogIntent.valueOf(it.intent.name), access, it.label, it.headingPrefix)
}

internal fun CoreCatalogAccess.catalog() = CatalogAccess.valueOf(name)
