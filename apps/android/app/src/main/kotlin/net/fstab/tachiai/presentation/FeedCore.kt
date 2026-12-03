package net.fstab.tachiai.presentation

import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale
import java.util.concurrent.atomic.AtomicLong
import net.fstab.tachiai.core.FailureRoute
import net.fstab.tachiai.core.FeedFailure
import net.fstab.tachiai.core.FeedFailureLine
import net.fstab.tachiai.core.FeedFailureMessage
import net.fstab.tachiai.core.FeedFailureReason
import net.fstab.tachiai.core.FeedProvider
import net.fstab.tachiai.core.FeedWaitingLine
import net.fstab.tachiai.core.FeedWaitingMessage
import net.fstab.tachiai.core.FeedWaitingProgramLine
import net.fstab.tachiai.core.PlayerFailure
import net.fstab.tachiai.core.PlayerFailureCategory
import net.fstab.tachiai.core.WaitingRemaining
import net.fstab.tachiai.platform.network.ProviderStartupFailure
import net.fstab.tachiai.core.ProviderStartupFailure as CoreStartupFailure

// The feed-failure decisions live in the shared core (#991). This file maps
// Android's values onto its neutral inputs and renders its structured
// messages in Android's English, which conformance/feed pins until the shared
// text catalog replaces these tables.

// Host-unique ids for the core's check, lookup, request and member identities.
private val feedIds = AtomicLong()
internal fun nextFeedId(): Long = feedIds.incrementAndGet()

internal fun PrototypeFailureReason.toCore(): FeedFailureReason = FeedFailureReason.valueOf(name)
internal fun FeedFailureReason.toPrototype(): PrototypeFailureReason = PrototypeFailureReason.valueOf(name)

// Media3's error codes as the core's neutral categories. The code itself is
// only shown in the feed text.
internal fun media3PlayerCategory(code: Int): PlayerFailureCategory = when (code) {
    1000 -> PlayerFailureCategory.UNSPECIFIED
    1001 -> PlayerFailureCategory.REMOTE
    1002 -> PlayerFailureCategory.BEHIND_LIVE_WINDOW
    1003 -> PlayerFailureCategory.TIMEOUT
    2000 -> PlayerFailureCategory.IO_UNSPECIFIED
    2001 -> PlayerFailureCategory.IO_CONNECTION_FAILED
    2002 -> PlayerFailureCategory.IO_CONNECTION_TIMEOUT
    else -> PlayerFailureCategory.OTHER
}
internal fun media3PlayerFailure(code: Int?): PlayerFailure? = code?.let { PlayerFailure(media3PlayerCategory(it), it) }

internal fun PrototypeFailureRoute.toCore(): FailureRoute = when (this) {
    PrototypeFailureRoute.SystemNetwork -> FailureRoute.SystemNetwork
    is PrototypeFailureRoute.Imported -> FailureRoute.Imported(title)
}
internal fun FailureRoute.toPrototype(): PrototypeFailureRoute = when (this) {
    FailureRoute.SystemNetwork -> PrototypeFailureRoute.SystemNetwork
    is FailureRoute.Imported -> PrototypeFailureRoute.Imported(title)
}

internal fun PrototypeService.toCore(): FeedProvider = when (this) {
    PrototypeService.ABEMA -> FeedProvider.ABEMA
    PrototypeService.TWITCH -> FeedProvider.TWITCH
}
internal fun ProviderStartupFailure.toCore(): CoreStartupFailure = CoreStartupFailure.valueOf(name)

internal fun PrototypeFeedFailure.toCore(): FeedFailure = FeedFailure(reason.toCore(), httpStatus,
    media3PlayerFailure(playerCode), transientPreparation, scheduledStartEpochMs, routes.map { it.toCore() },
    startup?.reason?.toCore())

// Local time and day formatting stays native. Text vectors substitute a token clock.
internal interface FeedClockText {
    // A short local time, e.g. "9:30 PM".
    fun time(epochMs: Long): String
    // A local time with seconds.
    fun timeWithSeconds(epochMs: Long): String
    // A short weekday, e.g. "Sat".
    fun weekday(epochMs: Long): String
    fun sameDay(epochMs: Long, nowEpochMs: Long): Boolean
}

internal class LocalFeedClockText(private val zone: ZoneId = ZoneId.systemDefault(),
    private val locale: Locale = Locale.getDefault()) : FeedClockText {
    private fun at(epochMs: Long) = Instant.ofEpochMilli(epochMs).atZone(zone)
    override fun time(epochMs: Long): String =
        DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).withLocale(locale).format(at(epochMs))
    override fun timeWithSeconds(epochMs: Long): String =
        DateTimeFormatter.ofLocalizedTime(FormatStyle.MEDIUM).withLocale(locale).format(at(epochMs))
    override fun weekday(epochMs: Long): String = DateTimeFormatter.ofPattern("EEE", locale).format(at(epochMs))
    override fun sameDay(epochMs: Long, nowEpochMs: Long) = at(epochMs).toLocalDate() == at(nowEpochMs).toLocalDate()
}

private const val NO_SYSTEM_NETWORK_FALLBACK = "Tachiai doesn't fall back to the System network."

internal fun feedFailureText(message: FeedFailureMessage, clock: FeedClockText = LocalFeedClockText()): String = buildString {
    append(when (val line = message.line) {
        is FeedFailureLine.Reason -> line.reason.toPrototype().message
        is FeedFailureLine.RouteFailed -> when (val route = line.route) {
            FailureRoute.SystemNetwork -> "The System network connection could not be prepared."
            is FailureRoute.Imported -> "The route ${route.title} could not be prepared. $NO_SYSTEM_NETWORK_FALLBACK"
        }
        is FeedFailureLine.RoutesExhausted ->
            "No configured route is working (${line.routes.joinToString(", ") { it.toPrototype().title }})." +
                if (line.noSystemFallback) " $NO_SYSTEM_NETWORK_FALLBACK" else ""
        FeedFailureLine.FellBehindLive -> "Playback fell behind live."
        FeedFailureLine.ConnectionInterrupted -> "Playback connection interrupted."
    })
    message.httpStatus?.let { append(" HTTP ").append(it).append('.') }
    message.playerCode?.let { append(" Player error ").append(it).append('.') }
    // An off-air refusal names when it was last checked (#557).
    message.checkedAtEpochMs?.let { append("\nLast checked at ").append(clock.timeWithSeconds(it)).append('.') }
}

internal fun waitingRemainingText(remaining: WaitingRemaining): String = when (remaining) {
    is WaitingRemaining.Seconds -> "${remaining.seconds} s"
    is WaitingRemaining.Minutes -> "${remaining.minutes} min"
    is WaitingRemaining.HoursMinutes -> "${remaining.hours} h ${remaining.minutes} min"
    is WaitingRemaining.Hours -> "${remaining.hours} h"
}

// programTitle: the waiting channel's scheduled program, when the message names one.
internal fun feedWaitingText(message: FeedWaitingMessage, programTitle: String?,
    clock: FeedClockText = LocalFeedClockText()): String {
    val now = message.nowEpochMs
    // Another local day names the weekday, e.g. "Sat 9:30 PM".
    fun moment(epochMs: Long) =
        if (clock.sameDay(epochMs, now)) "at ${clock.time(epochMs)}" else "${clock.weekday(epochMs)} ${clock.time(epochMs)}"
    val line = when (val first = message.line) {
        FeedWaitingLine.ChannelWaiting -> "Waiting for this channel to go live."
        FeedWaitingLine.ChannelNotOpen -> "This channel isn't open for viewing right now. Waiting for it to open."
        FeedWaitingLine.BroadcastWaiting -> "Waiting for this broadcast to start."
        is FeedWaitingLine.StartsAt ->
            "Not live yet. Starts ${moment(first.startEpochMs)} (in ${waitingRemainingText(first.remaining)})."
        is FeedWaitingLine.ShouldHaveStarted -> "Not live yet. Should have started ${moment(first.startEpochMs)}."
    }
    val scheduled = when (val program = message.program) {
        is FeedWaitingProgramLine.ScheduledNow -> "Scheduled now: $programTitle (until " +
            "${if (clock.sameDay(program.endEpochMs, now)) "" else clock.weekday(program.endEpochMs) + " "}${clock.time(program.endEpochMs)})."
        is FeedWaitingProgramLine.Next ->
            "Next: $programTitle ${moment(program.startEpochMs)} (in ${waitingRemainingText(program.remaining)})."
        null -> null
    }
    return listOfNotNull(line, scheduled, message.lastCheckedEpochMs?.let { "Last checked ${clock.time(it)}" })
        .joinToString("\n")
}
