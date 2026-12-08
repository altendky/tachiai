package net.fstab.tachiai.platform.network

import android.content.Context
import android.os.SystemClock
import net.fstab.tachiai.core.RouteEffect
import net.fstab.tachiai.core.render
import net.fstab.tachiai.core.routeStartupLimits
import net.fstab.tachiai.core.routeStartupStatus
import net.fstab.tachiai.core.routeStartupStatusText

// The shared core's route startup limits (#991): a walk's deadline, which
// also bounds the wait for a route to be ready, and the wait for a previous
// walk's cleanup.
internal val ROUTE_STARTUP_LIMITS = routeStartupLimits()

// Worker only: construction reads the settings for the process's route
// engine and opens the scope from them. Foreground cancellation is separate
// from configuration reconciliation.
internal fun androidProviderRouteStartup(context: Context, pool: ProviderRoutePoolSnapshot,
    onProgress: (ProviderStartupProgress) -> Unit = {}): ProviderRouteStartup {
    val application = context.applicationContext
    val captured = pool.configuredInstance
    val deadline = Math.addExact(SystemClock.elapsedRealtime(), ROUTE_STARTUP_LIMITS.startupDeadlineMs)
    // Each startup gate re-reads the settings (#752); unchanged store
    // revisions keep the last snapshot.
    return ProviderRouteStartup(pool, deadline, SystemClock::elapsedRealtime, isCurrent = { false },
        onProgress = onProgress, canPublishLocally = { !ProviderStartupScopeCleanup.isPoisoned(captured.id) },
        engine = RouteOwnershipEngine.process, settings = androidRouteSettingsRead(application))
}

// #271: a playback route switch's walk. The process engine opened its scope
// and asked for this first attempt; `pool` is the same captured pool.
internal fun androidProviderRouteSwitchStartup(context: Context, pool: ProviderRoutePoolSnapshot,
    attempt: RouteEffect.TryRoute): ProviderRouteStartup {
    val captured = pool.configuredInstance
    return ProviderRouteStartup(pool, attempt.deadlineMs ?: Math.addExact(SystemClock.elapsedRealtime(), ROUTE_STARTUP_LIMITS.startupDeadlineMs),
        SystemClock::elapsedRealtime, isCurrent = { false },
        canPublishLocally = { !ProviderStartupScopeCleanup.isPoisoned(captured.id) },
        engine = RouteOwnershipEngine.process, settings = androidRouteSettingsRead(context), attached = attempt)
}

// A provider page's startup status line: the shared core's value (R11) and
// English.
internal fun providerStartupStatus(progress: ProviderStartupProgress): String =
    routeStartupStatusText(routeStartupStatus(progress.toCore())).render()
