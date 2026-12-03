package net.fstab.tachiai.platform.network

import android.content.Context
import android.os.SystemClock
import net.fstab.tachiai.core.RouteStartupStatus
import net.fstab.tachiai.core.routeStartupStatus
import net.fstab.tachiai.feature.connections.legacyProviderSettings
import net.fstab.tachiai.feature.connections.providerInstanceStore

// Construction is memory-only; isCurrent is invoked only by startup workers.
// Foreground cancellation is separate from configuration reconciliation.
internal fun androidProviderRouteStartup(context: Context, pool: ProviderRoutePoolSnapshot,
    onProgress: (ProviderStartupProgress) -> Unit = {}): ProviderRouteStartup =
    androidProviderRouteSwitchStartup(context, pool, emptySet(), onProgress)

// #271: a playback route switch's scope skips routes that failed in its pass.
internal fun androidProviderRouteSwitchStartup(context: Context, pool: ProviderRoutePoolSnapshot,
    skipRouteIdentities: Set<String>, onProgress: (ProviderStartupProgress) -> Unit = {}): ProviderRouteStartup {
    val application = context.applicationContext
    val captured = pool.configuredInstance
    val deadline = Math.addExact(SystemClock.elapsedRealtime(), 45_000L)
    // Each startup gate re-checks the pool (#752); unchanged store revisions
    // keep its last matching verdict. Built on the first worker check.
    val reads by lazy {
        ProviderRouteOwnerReads(providerInstanceStore(application), connectionProfileStore(application),
            { legacyProviderSettings(application) })
    }
    return ProviderRouteStartup(pool, deadline, SystemClock::elapsedRealtime, isCurrent = {
        providerRoutePoolCurrent(reads, pool)
    }, onProgress = onProgress, canPublishLocally = { !ProviderStartupScopeCleanup.isPoisoned(captured.id) },
        skipRouteIdentities = skipRouteIdentities)
}

// A provider page's startup status line: the shared core's value (R11) in
// Android's English.
internal fun providerStartupStatus(progress: ProviderStartupProgress): String =
    when (val status = routeStartupStatus(progress.toCore())) {
        RouteStartupStatus.WaitingForRoute -> "Waiting for route"
        is RouteStartupStatus.Trying -> "Trying ${status.ordinal} of ${status.count} · ${status.route.label()}"
        is RouteStartupStatus.Closing -> "Closing route ${status.ordinal}"
        is RouteStartupStatus.Using -> "Using ${status.route.label()}"
        is RouteStartupStatus.UsingSignIn -> "Using ${status.route.label()} · sign-in"
        RouteStartupStatus.Cancelled -> "Connection cancelled"
        RouteStartupStatus.TimedOut -> "Connection timed out"
        RouteStartupStatus.RoutesChanged -> "Routes changed · retry"
        RouteStartupStatus.CleanupUnconfirmed -> "Connection cleanup unconfirmed"
        RouteStartupStatus.AllFailed -> "All configured routes failed"
        RouteStartupStatus.Stopped -> "Connection stopped"
    }
