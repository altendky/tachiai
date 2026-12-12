package net.fstab.tachiai.platform.media

import net.fstab.tachiai.core.DelayBuildPlan
import net.fstab.tachiai.core.delayBuildRecordedMs
import net.fstab.tachiai.core.delayBuildPaneText
import net.fstab.tachiai.core.ViewerStatus
import net.fstab.tachiai.core.render
import net.fstab.tachiai.core.timingConstants
import net.fstab.tachiai.core.viewerStatusText

// Building delay (#618, user decision 5 of 2026-11-25); the rules are the
// shared core's (#991). A Timing change or a
// saved-offset restore that needs a live feed further behind live than its
// recorded history reaches, but within the delay limit, first moves that feed
// back as far as its history allows, then holds it on that frame while the
// other feed and its audio keep playing. The held feed's rewind buffer grows
// while it is held (#697), so once the other feed has played on by the
// shortfall the held feed is exactly where it needs to be, and it resumes.

internal enum class NativeDelayBuildOutcome {
    // Hold `side` until the other feed has played on by -movementMs.
    BUILD,
    // The feed to hold already has the history, so the shortfall is not
    // recorded history; the ordinary refusal stands.
    NOT_NEEDED,
    // A delay builds only while both feeds play.
    NOT_PLAYING,
    // Past the delay limit; refused with the delay limit status.
    DELAY_LIMITED,
    UNAVAILABLE,
}

// side: the feed held back; movementMs: how far it moves back relative to the
// other feed (negative); deltaMs: the request (positive = A later relative to B).
internal data class NativeDelayBuildPlan(val outcome: NativeDelayBuildOutcome, val side: NativeMixedSide? = null,
    val movementMs: Long = 0, val deltaMs: Long = 0)

// Whether a relative request that found no full step can be built by holding
// the feed that moves back (the core's delay_build_plan). Positive delta = A
// later relative to B, so B is held; negative, A is held. Only a live feed can
// be held to build a delay: a replay has its whole history already.
internal fun DelayBuildPlan.native() =
    NativeDelayBuildPlan(NativeDelayBuildOutcome.valueOf(outcome.name), side?.native(), movementMs, deltaMs)

// How far back the feed to delay moves at once, using the history it already
// has: back to the core's delay-build hold margin inside its oldest point, and
// never the whole movement (that would be an ordinary shift).
internal fun nativeDelayBuildRecordedMs(positionMs: Long?, movementMs: Long): Long =
    delayBuildRecordedMs(positionMs, movementMs)

// A Timing step while a delay builds (user, 2026-11-25).
internal enum class NativeDelayBuildAdjustment { ADDED, REDUCED, DELAY_LIMITED, UNAVAILABLE, NOT_BUILDING }

// Beyond the requested amount, how long the other feed may stall (buffering,
// advertisements) before the build gives up.
internal val DELAY_BUILD_SLACK_MS: Long = timingConstants().delayBuildSlackMs

// The held feed resumes by a seek, which also resets Media3's live target
// offset to the built delay; resuming without one would let live speed
// control play it faster until the delay was gone. A resume that has not
// reached playback by then fails.
internal val DELAY_BUILD_RESUME_LIMIT_MS: Long = timingConstants().delayBuildResumeLimitMs

// What the viewer shows in the held feed's pane, counting down.
internal data class NativeDelayBuildState(val side: NativeMixedSide, val remainingMs: Long, val totalMs: Long)

// How a build ended. completed: the offset was applied on resume. restored:
// a canceled build moved the held feed back to its previous relationship, so
// the applied offset is unchanged; otherwise it is unknown.
internal data class NativeDelayBuildEnd(val side: NativeMixedSide, val completed: Boolean, val restored: Boolean,
    val canceled: Boolean, val status: ViewerStatus) {
    val message: String get() = viewerStatusText(status).render()
}

// "Building delay… 1:30", whole seconds rounded up so it reaches 0:00 only
// as the feed resumes (the shared core's wording).
internal fun delayBuildLabel(remainingMs: Long): String = delayBuildPaneText(remainingMs).render()
