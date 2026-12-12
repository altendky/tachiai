package net.fstab.tachiai.platform.web

import java.net.URI
import net.fstab.tachiai.core.BrowserPermission
import net.fstab.tachiai.core.browserPermissionGranted
import net.fstab.tachiai.provider.ProviderAdapter

// The rule is the shared core's (browser_permission_granted, #1500), which the
// desktop's provider frames use too; the adapter decides the origin.
internal object MediaPermissionPolicy {
    fun grantProtectedMediaOnly(
        adapter: ProviderAdapter,
        origin: URI,
        requestedResources: Array<String>,
        protectedMediaResource: String,
    ): Array<String> {
        val requested = requestedResources.map {
            if (it == protectedMediaResource) BrowserPermission.PROTECTED_MEDIA else BrowserPermission.OTHER
        }
        return if (browserPermissionGranted(requested, adapter.isProtectedMediaOriginAllowed(origin))) {
            arrayOf(protectedMediaResource)
        } else {
            emptyArray()
        }
    }
}
