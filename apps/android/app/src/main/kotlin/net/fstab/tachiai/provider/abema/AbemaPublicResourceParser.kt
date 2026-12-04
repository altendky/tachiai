package net.fstab.tachiai.provider.abema

import net.fstab.tachiai.model.LinkException
import net.fstab.tachiai.model.abemaLinkTitle
import net.fstab.tachiai.model.parseAbemaLink
import net.fstab.tachiai.presentation.ProviderId
import net.fstab.tachiai.presentation.catalog
import net.fstab.tachiai.presentation.model
import net.fstab.tachiai.presentation.wellFormedUtf16
import net.fstab.tachiai.provider.catalog.CatalogEntry
import net.fstab.tachiai.provider.catalog.CatalogResource

// The link rules are the shared model's (#991, core-data-model.md "Public
// links"); this file adapts Android's catalog types.

// Tachiai's own title for a recognized link before provider metadata (#643:
// never translated). Null when the resource is not one this parser makes.
internal fun abemaPublicResourceTitle(resource: CatalogResource): String? {
    if (resource.providerId != ProviderId("abema")) return null
    return abemaLinkTitle(resource.model())
}

// Local syntax recognition only: no account, metadata, existence or playback
// check. Keep public identifiers, never the original URL or its rejected parts.
internal fun parseAbemaPublicResource(input: String): CatalogEntry? {
    if (!wellFormedUtf16(input)) return null
    val entry = try { parseAbemaLink(input) } catch (_: LinkException) { return null }
    return CatalogEntry(checkNotNull(entry.resource.catalog(ProviderId("abema"))), entry.title)
}
