package net.fstab.tachiai.platform.network

import routebridge.Routebridge

internal object HttpProxyRouteProtocol : RouteProtocol {
    override val kind = ConnectionKind("http-connect")
    override fun createBackend(profile: ConnectionProfile, security: RouteProxySecurity, preparation: RoutePreparation): RouteBackend = NativeRouteBackend(
        Routebridge.newHttpProxy(profile.configuration, security.username, security.password, security.realm, security.allowedHosts), security.purpose,
    )
}
