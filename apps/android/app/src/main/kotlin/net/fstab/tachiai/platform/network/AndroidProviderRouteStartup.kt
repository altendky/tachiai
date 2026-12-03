package net.fstab.tachiai.platform.network

import android.content.Context
import android.os.SystemClock
import net.fstab.tachiai.core.RouteEffect
import net.fstab.tachiai.core.RouteStartupStatus
import net.fstab.tachiai.core.routeStartupStatus

// Worker only: construction reads the settings for the process's route
// engine and opens the scope from them. Foreground cancellation is separate
// from configuration reconciliation.
internal fun androidProviderRouteStartup(context: Context, pool: ProviderRoutePoolSnapshot,
    onProgress: (ProviderStartupProgress) -> Unit = {}): ProviderRouteStartup {
    val application = context.applicationContext
    val captured = pool.configuredInstance
    val deadline = Math.addExact(SystemClock.elapsedRealtime(), 45_000L)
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
    return ProviderRouteStartup(pool, attempt.deadlineMs ?: Math.addExact(SystemClock.elapsedRealtime(), 45_000L),
        SystemClock::elapsedRealtime, isCurrent = { false },
        canPublishLocally = { !ProviderStartupScopeCleanup.isPoisoned(captured.id) },
        engine = RouteOwnershipEngine.process, settings = androidRouteSettingsRead(context), attached = attempt)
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
