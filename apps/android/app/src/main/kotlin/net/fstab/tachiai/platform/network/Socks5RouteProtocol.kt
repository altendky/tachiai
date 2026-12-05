package net.fstab.tachiai.platform.network

import routebridge.Routebridge

internal object Socks5RouteProtocol : RouteProtocol {
    override val kind = ConnectionKind("socks5", "SOCKS5 proxy")
    override val formatLabel = "socks5:// proxy URL"
    override val importHint = "a socks5:// proxy URL with an explicit port"
    override fun createBackend(profile: ConnectionProfile, security: RouteProxySecurity, preparation: RoutePreparation): RouteBackend = NativeRouteBackend(
        Routebridge.newSocks5(profile.configuration, security.username, security.password, security.realm, security.allowedHosts), security.purpose,
    )
}
