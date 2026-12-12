package net.fstab.tachiai.provider

import java.net.URI
import net.fstab.tachiai.presentation.ProviderId
import net.fstab.tachiai.presentation.ResourceLocator

enum class BrowserCommand {
    PLAY,
    PAUSE,
    MUTE,
    UNMUTE,
    VOLUME_DOWN,
    VOLUME_UP,
}

enum class BrowserIdentity {
    DEFAULT,
    MOBILE_CHROME,
    DESKTOP_CHROME,
}

data class BrowserRequest(
    val url: String,
    val isPackagedAsset: Boolean = false,
    val acceptsThirdPartyCookies: Boolean = false,
    val browserIdentity: BrowserIdentity = BrowserIdentity.DEFAULT,
    // Native viewport configuration, independent of provider DOM knowledge.
    val useWideViewport: Boolean = false,
    val loadWithOverviewMode: Boolean = false,
)

interface ProviderAdapter {
    val id: ProviderId
    val displayName: String

    fun browserRequest(resource: ResourceLocator): BrowserRequest

    fun isTopLevelNavigationAllowed(uri: URI): Boolean

    fun isProtectedMediaOriginAllowed(uri: URI): Boolean

    fun isDiagnosticRouteAllowed(uri: URI): Boolean = false

    fun scriptFor(command: BrowserCommand, requestedUri: URI, currentUri: URI): String?
}

internal fun URI.isExactHttpsOrigin(hostname: String): Boolean =
    scheme.equals("https", ignoreCase = true) &&
        host.equals(hostname, ignoreCase = true) &&
        userInfo == null &&
        (port == -1 || port == 443)
