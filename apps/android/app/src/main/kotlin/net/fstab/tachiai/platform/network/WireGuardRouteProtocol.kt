package net.fstab.tachiai.platform.network

import routebridge.Routebridge

internal object WireGuardRouteProtocol : RouteProtocol {
    override val kind = ConnectionKind("wireguard", "WireGuard")
    override val formatLabel = "WireGuard configuration"
    override val importHint = "a WireGuard configuration"
    // Where this process's leases come from. The ordinary process owns the
    // devices; the playback process installs a Binder lease source at startup
    // so it never starts a second device with the same key (#275).
    @Volatile internal var leases: (ConnectionProfile, RouteProxySecurity, RoutePreparation) -> RouteBackend =
        { profile, security, _ -> leaseLocally(profile, security) }

    // Every lease of this key pair in the process shares one device.
    internal fun leaseLocally(profile: ConnectionProfile, security: RouteProxySecurity): RouteBackend =
        RouteEngineOwner.shared.lease(routeConfigurationKey(profile), checkNotNull(routeConflictKey(profile)), security) {
            NativeRouteEngine(Routebridge.newWireGuardEngine(profile.configuration))
        }

    // Renewal-job leases (#275 stage 5) come from the same owner. The job's
    // Network is used only if that owner must start a job-bound device.
    @Volatile internal var jobLeases: (ConnectionProfile, RouteProxySecurity, RoutePreparation, RouteJobNetwork) -> RouteBackend =
        { profile, security, _, job -> leaseLocallyForJob(profile, security, job) }

    internal fun leaseLocallyForJob(profile: ConnectionProfile, security: RouteProxySecurity, job: RouteJobNetwork): RouteBackend =
        RouteEngineOwner.shared.leaseForJob(routeConfigurationKey(profile), checkNotNull(routeConflictKey(profile)), security) {
            val egress = job.egress()
            try { NativeRouteEngine(Routebridge.newWireGuardBoundEngine(profile.configuration, egress)) }
            catch (error: Throwable) {
                // The native start cancelled this scope; anything it could not
                // confirm keeps the identity blocked.
                if (!runCatching { egress.cancel(); egress.isCleanupConfirmed() }.getOrDefault(false)) {
                    runCatching(egress::reportCleanupUnconfirmed)
                    retainedJobScopes.add(egress)
                    throw RouteEngineOwner.CleanupUnconfirmed()
                }
                throw error
            }
        }
    private val retainedJobScopes = java.util.concurrent.ConcurrentLinkedQueue<RouteNetworkEgress>()

    // The bound path: a renewal job's lease, never a device of its own.
    internal fun createJobBackend(profile: ConnectionProfile, security: RouteProxySecurity, preparation: RoutePreparation,
        job: RouteJobNetwork): RouteBackend {
        preparation.checkActive()
        return jobLeases(profile, security, preparation, job)
    }

    override fun createBackend(profile: ConnectionProfile, security: RouteProxySecurity, preparation: RoutePreparation): RouteBackend {
        preparation.checkActive()
        return leases(profile, security, preparation)
    }
}
