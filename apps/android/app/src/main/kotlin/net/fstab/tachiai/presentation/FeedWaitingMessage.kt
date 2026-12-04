package net.fstab.tachiai.presentation

import java.time.ZoneId
import java.util.Locale
import net.fstab.tachiai.core.LocalTextFormats
import net.fstab.tachiai.core.FeedWaitingProgram as CoreWaitingProgram
import net.fstab.tachiai.core.feedWaitingMessage as coreFeedWaitingMessage
import net.fstab.tachiai.core.feedWaitingText
import net.fstab.tachiai.core.render
import net.fstab.tachiai.core.waitingRemaining as coreWaitingRemaining
import net.fstab.tachiai.core.waitingRemainingText

// A program from a waiting channel's schedule (#560): the one scheduled now,
// or the next one. Display only; it is not a promise the channel is live.
internal data class FeedWaitingProgram(val title: String, val startEpochMs: Long, val endEpochMs: Long, val now: Boolean) {
    override fun toString() = "FeedWaitingProgram(redacted)"
}

// A waiting feed's pane text (#587): one brief line, a waiting channel's
// scheduled program when known (#560), then when it was last checked. Times
// use the device's zone and locale. A start time is the provider's schedule,
// shown as given; it is not a promise the show is live.
internal fun feedWaitingMessage(kind: FeedWaitingKind, startEpochMs: Long?, lastCheckedEpochMs: Long?,
    nowEpochMs: Long, zone: ZoneId = ZoneId.systemDefault(), locale: Locale = Locale.getDefault(),
    program: FeedWaitingProgram? = null, notOpen: Boolean = false): String =
    feedWaitingText(coreFeedWaitingMessage(kind.toCore(), startEpochMs, lastCheckedEpochMs, nowEpochMs,
        program?.let { CoreWaitingProgram(it.startEpochMs, it.endEpochMs, it.now) }, notOpen),
        program?.title.orEmpty()).render(LocalTextFormats(zone, locale))

// Seconds under a minute, minutes under an hour, hours and minutes under a
// day, then whole hours. Rounded up, so it never reads "in 0 s" early.
internal fun waitingRemaining(remainingMs: Long): String = waitingRemainingText(coreWaitingRemaining(remainingMs)).render()
