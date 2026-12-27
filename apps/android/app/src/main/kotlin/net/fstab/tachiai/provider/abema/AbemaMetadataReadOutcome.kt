package net.fstab.tachiai.provider.abema

import net.fstab.tachiai.core.AbemaMetadataRead
import net.fstab.tachiai.core.CatalogPageFailure
import net.fstab.tachiai.core.abemaMetadataCategoryFailure

// A failed metadata read's closed IPC outcome (#1229). The shared core reads
// the category, as for the Apple app's guest reads.
internal fun abemaMetadataReadOutcome(read: AbemaMetadataRead, category: String): String =
    when (abemaMetadataCategoryFailure(read, category)) {
        CatalogPageFailure.NOT_FOUND -> "NOT_FOUND"
        CatalogPageFailure.RATE_LIMITED -> "RATE_LIMITED"
        else -> "TEMPORARY"
    }
