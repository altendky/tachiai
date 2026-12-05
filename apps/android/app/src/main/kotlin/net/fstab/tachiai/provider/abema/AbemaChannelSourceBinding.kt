package net.fstab.tachiai.provider.abema

import java.net.URI
import net.fstab.tachiai.core.AbemaSourceOwner
import net.fstab.tachiai.core.abemaSourceBindingUri

// App-owned canonical projection only; provider metadata and the fresh token
// stay in the owning JS runtime. The signed URI is transient native input.
internal fun parseAbemaChannelSourceBinding(text: String?, expectedId: String, modernChannelContext: Boolean = false): URI? = runCatching {
    if (!validAbemaChannelIdentity(expectedId)) return null
    val uri = URI(abemaSourceBindingUri(text, AbemaSourceOwner.CHANNEL, expectedId) ?: return null)
    uri.takeIf { AbemaNativeBootstrapPolicy.allowsNewsSource(it, approvedPrototype = true, channelId = expectedId,
        modernChannelContext = modernChannelContext) }
}.getOrNull()
