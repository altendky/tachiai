package net.fstab.tachiai.provider.abema

import java.net.URI
import net.fstab.tachiai.core.AbemaSlotBindingMode
import net.fstab.tachiai.core.abemaSlotBindingMode
import net.fstab.tachiai.core.abemaSlotBindingUri

// Canonical app-owned JSON only. Provider responses and the fresh token are
// checked in the owning JS runtime; neither URI nor mode establishes authority.
internal class AbemaSlotPlaybackBinding(val uri: URI, val chase: Boolean, val linear: Boolean = false) {
    init { require(!chase || !linear) }
    override fun toString() = "AbemaSlotPlaybackBinding(redacted)"
}

internal fun parseAbemaSlotPlaybackBinding(text: String?, expectedChannelId: String,
    expectedSlotId: String, allowLinear: Boolean = false,
    modernChannelContext: Boolean = false): AbemaSlotPlaybackBinding? = runCatching {
    if (!validAbemaSlotSourceOwner(expectedChannelId, expectedSlotId)) return null
    // The shared core reads the canonical projection (#991); the URI policies stay here.
    val mode = abemaSlotBindingMode(text, expectedChannelId, expectedSlotId, allowLinear) ?: return null
    val selected = abemaSlotBindingUri(text, expectedChannelId, expectedSlotId, allowLinear) ?: return null
    val chase = mode == AbemaSlotBindingMode.CHASE
    val linear = mode == AbemaSlotBindingMode.LINEAR
    val uri = URI(selected).takeIf {
        if (linear) it.port == -1 && AbemaNativeBootstrapPolicy.allowsNewsSource(it, approvedPrototype = true,
            channelId = expectedChannelId, modernChannelContext = modernChannelContext)
        else allowsAbemaSlotSource(it, expectedChannelId, expectedSlotId)
    } ?: return null
    AbemaSlotPlaybackBinding(uri, chase, linear)
}.getOrNull()

// Ordinary-only compatibility: callers must explicitly adopt the mode-bearing
// contract and obtain their own fresh authority before enabling Chase. Linear
// playback additionally requires the caller's explicit continuing-channel intent.
internal fun parseAbemaSlotSourceBinding(text: String?, expectedChannelId: String, expectedSlotId: String): URI? =
    parseAbemaSlotPlaybackBinding(text, expectedChannelId, expectedSlotId)?.takeIf { !it.chase }?.uri
