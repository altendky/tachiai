package net.fstab.tachiai.provider.abema

import net.fstab.tachiai.core.AbemaMetadataRead
import net.fstab.tachiai.core.CatalogPageFailure
import net.fstab.tachiai.core.abemaMetadataReadFailure

// A failed metadata read's closed IPC outcome (#1229). The shared core decides
// what the refusal status means, as for the web's series content list; only a
// GUEST_<read>_HTTP_<status> category of this read carries a status.
internal fun abemaMetadataReadOutcome(read: AbemaMetadataRead, category: String): String {
    val prefix = "GUEST_" + when (read) {
        AbemaMetadataRead.SERIES -> "SERIES"
        AbemaMetadataRead.EPISODE -> "EPISODE"
        AbemaMetadataRead.SLOT -> "SLOT"
        AbemaMetadataRead.SCHEDULE -> "SCHEDULE"
        AbemaMetadataRead.SEARCH -> "SEARCH"
        AbemaMetadataRead.REPLAY_LENGTHS -> "REPLAY"
    } + "_HTTP_"
    val status = category.takeIf { it.startsWith(prefix) }?.removePrefix(prefix)
        ?.takeIf { it.length == 3 && it.all(Char::isDigit) }?.toInt()
    return when (abemaMetadataReadFailure(read, status)) {
        CatalogPageFailure.NOT_FOUND -> "NOT_FOUND"
        CatalogPageFailure.RATE_LIMITED -> "RATE_LIMITED"
        else -> "TEMPORARY"
    }
}
