package net.fstab.tachiai.provider.abema

import java.net.URI
import net.fstab.tachiai.core.AbemaSourceOwner
import net.fstab.tachiai.core.abemaSourceBindingUri

// Read only an app-owned stringify projection. Provider metadata was already
// bounded/duplicate-checked in JS; no bearer/license fields cross this seam.
internal fun parseAbemaEpisodeSourceBinding(text: String?, expectedId: String): URI? = runCatching {
    if (!validAbemaEpisodeIdentity(expectedId)) return null
    val uri = URI(abemaSourceBindingUri(text, AbemaSourceOwner.EPISODE, expectedId) ?: return null)
    uri.takeIf { abemaReplaySelectedSourcePolicy(it, AbemaReplayCdnScope.APPROVED_PROTOTYPE, expectedId) == AbemaReplayUriPolicy.ALLOWED }
}.getOrNull()
