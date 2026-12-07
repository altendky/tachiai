package net.fstab.tachiai.platform.net

import java.io.IOException
import java.net.HttpURLConnection
import net.fstab.tachiai.core.providerHttpRedirect

// A provider's redirect fails its request as one that got no answer, before
// any next hop (#1237), as the web's fetch with redirect: 'error' and
// Android's WebView helpers do. The shared core decides what a redirect is.
// The Location is read only for a status that could be a redirect, and only
// whether one is named, never its value.
internal class ProviderRedirectRefused : IOException("Provider redirect refused")

internal fun refuseProviderRedirect(connection: HttpURLConnection, status: Int) {
    if (providerHttpRedirect(status, true) && providerHttpRedirect(status, connection.getHeaderField("Location") != null))
        throw ProviderRedirectRefused()
}
