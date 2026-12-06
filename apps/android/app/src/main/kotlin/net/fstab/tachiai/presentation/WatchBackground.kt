package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.PlaybackNotice
import net.fstab.tachiai.core.WatchLine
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

// The picker's line on resume, from the core's: null leaves the picker as it
// was, and an empty line clears it to its idle state (#1262).
internal fun resumeLine(line: WatchLine, noticeLine: (PlaybackNotice) -> String): String? = when (line) {
    is WatchLine.Unchanged -> null
    is WatchLine.Cleared -> ""
    is WatchLine.Shown -> noticeLine(line.notice)
}
