package net.fstab.tachiai.platform.network

import net.fstab.tachiai.platform.diagnostics.FailureStage

import java.io.IOException
import routebridge.Route
import routebridge.Routebridge

// The shared model's parser matches the native adapter's bounded policy
// grammar. It does not establish cryptographic validity; native Core must
// validate the inline certificates and unencrypted key before a handshake.
internal object OpenVpnRouteProtocol : RouteProtocol {
    override val kind = ConnectionKind("openvpn", "OpenVPN")
    override val formatLabel = "certificate-only OpenVPN configuration"
    override val importHint = "a certificate-only OpenVPN configuration with one numeric remote and inline CA, certificate and key"
    override fun createBackend(profile: ConnectionProfile, security: RouteProxySecurity, preparation: RoutePreparation): RouteBackend {
        val native = Routebridge.newRoutePreparation()
        var registration: AutoCloseable? = null
        var route: Route? = null
        try {
            preparation.checkActive()
            registration = preparation.onCancel(native::cancel)
            val result = Routebridge.newOpenVPNPrepared(profile.configuration, security.username, security.password,
                security.realm, security.allowedHosts, native)
            route = result.route
            // Cancel only signals a Go context; native cleanup belongs to its
            // worker. Remove the hook before handing off or closing a route.
            registration.close()
            registration = null
            if (result.code.toInt() == 6) preparation.recordCleanupFailure()
            if (result.code.toInt() != 0 || route == null) throw IOException("OpenVPN route preparation failed")
            preparation.checkActive()
            return NativeRouteBackend(checkNotNull(route), security.purpose).also { route = null }
        } catch (error: Exception) {
            if (!preparation.isCancelled) preparation.diagnostics.report(FailureStage.OPENVPN_PREPARE, error)
            registration?.close()
            registration = null
            native.cancel()
            runCatching { route?.close() }.onFailure {
                preparation.recordCleanupFailure(FailureStage.ROUTE_CREATE_ROLLBACK, it)
            }
            throw IOException("OpenVPN route could not be initialized")
        } finally {
            registration?.close()
        }
    }

}
