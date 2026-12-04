package net.fstab.tachiai.platform.network

import net.fstab.tachiai.platform.diagnostics.FailureStage

import java.io.IOException
import routebridge.Route
import routebridge.Routebridge

// The shared model parses a conservative subset of the native certificate-only
// endpoint policy. Parsing PEM grammar does not validate certificates, CA
// authority or private-key matches; native GnuTLS remains authoritative before
// any gateway handshake.
internal object OpenConnectRouteProtocol : RouteProtocol {
    override val kind = ConnectionKind("openconnect", "OpenConnect")
    override val formatLabel = "certificate-only OpenConnect configuration"
    override val importHint = "an [OpenConnect] certificate-only configuration with an HTTPS Server, numeric IPv4 Bootstrap and inline CA, certificate and key"
    override fun createBackend(profile: ConnectionProfile, security: RouteProxySecurity, preparation: RoutePreparation): RouteBackend {
        val native = Routebridge.newRoutePreparation()
        var registration: AutoCloseable? = null
        var route: Route? = null
        try {
            preparation.checkActive()
            val (parts, key) = checkNotNull(profile.openConnectParts())
            registration = preparation.onCancel(native::cancel)
            val result = Routebridge.newOpenConnectPrepared(parts.server, parts.bootstrap, parts.ca, parts.cert, key,
                security.username, security.password, security.realm, security.allowedHosts, native)
            route = result.route
            registration.close()
            registration = null
            if (result.code.toInt() == 6) preparation.recordCleanupFailure()
            if (result.code.toInt() != 0 || route == null) throw IOException("OpenConnect route preparation failed")
            preparation.checkActive()
            return NativeRouteBackend(checkNotNull(route), security.purpose).also { route = null }
        } catch (error: Exception) {
            if (!preparation.isCancelled) preparation.diagnostics.report(FailureStage.OPENCONNECT_PREPARE, error)
            registration?.close()
            registration = null
            native.cancel()
            runCatching { route?.close() }.onFailure {
                preparation.recordCleanupFailure(FailureStage.ROUTE_CREATE_ROLLBACK, it)
            }
            throw IOException("OpenConnect route could not be initialized")
        } finally { registration?.close() }
    }
}
