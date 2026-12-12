package net.fstab.tachiai.platform.web

import java.net.URI
import net.fstab.tachiai.provider.isExactHttpsOrigin

internal object PackagedAssetPolicy {
    const val HOST = "appassets.androidplatform.net"

    fun allows(uri: URI, isPackagedPage: Boolean): Boolean =
        isPackagedPage &&
            uri.isExactHttpsOrigin(HOST) &&
            uri.rawPath == uri.path

    fun isAssetHost(uri: URI): Boolean = uri.host.equals(HOST, ignoreCase = true)
}
