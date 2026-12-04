package net.fstab.tachiai.presentation

import java.time.ZoneId
import java.util.Locale
import net.fstab.tachiai.core.LocalTextFormats
import net.fstab.tachiai.core.feedFailureMessage
import net.fstab.tachiai.core.feedFailureText
import net.fstab.tachiai.core.render

// An off-air refusal looks identical after every Retry (#557), so it names when
// it was last checked. Seconds make a quick repeat visibly different. The time
// uses the device's zone and locale; it is not a provider schedule claim.
internal fun channelNotAiringMessage(failure: PrototypeFeedFailure, checkedAtEpochMs: Long,
    zone: ZoneId = ZoneId.systemDefault(), locale: Locale = Locale.getDefault()): String =
    feedFailureText(feedFailureMessage(failure.toCore(), true, checkedAtEpochMs)).render(LocalTextFormats(zone, locale))
