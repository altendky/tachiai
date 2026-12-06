package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.WatchPhase

// Where Watch is as the activity pauses, for the shared core's
// watchBackground (#1249), which decides what stops. The desktop and web
// apps report the same phases when their window or tab is hidden.
internal fun watchPhase(viewerOpen: Boolean, checking: Boolean, awaitingSignIn: Boolean): WatchPhase = when {
    viewerOpen -> WatchPhase.VIEWING
    checking -> WatchPhase.STARTING
    awaitingSignIn -> WatchPhase.AWAITING_SIGN_IN
    else -> WatchPhase.IDLE
}
