package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.PairOffsetReadback
import net.fstab.tachiai.core.PairOffsetReadbackMessage
import net.fstab.tachiai.core.TimelineConsistency
import net.fstab.tachiai.core.pairOffsetReadbackText
import net.fstab.tachiai.core.pairOffsetReadbackView
import net.fstab.tachiai.core.pairOffsetToggleStateText
import net.fstab.tachiai.core.pairOffsetToggleText
import net.fstab.tachiai.core.render

// The session owner publishes its offset value and confirmed applied timing.
// Save failures belong in message; the value need not have reached storage.
// Unknown applied timing stays null. The UI never assumes a seek completed.
// hostText words the host's own message (a session's host reason). timeline
// says whether marked timestamps' timelines still agree, when there are any.
internal data class ViewerPairOffsetReadback(
    val savedOffsetMs: Long?,
    val enabled: Boolean,
    val appliedOffsetMs: Long?,
    val busy: Boolean = false,
    val available: Boolean = true,
    val message: PairOffsetReadbackMessage? = null,
    val offsetActive: Boolean? = null,
    val hasCorrespondence: Boolean = false,
    val timeline: TimelineConsistency? = null,
    val hostText: String = "",
)

// A run's readback as the shared core decides it (#1557), with the host's text.
internal fun PairOffsetReadback.viewer(hostText: String) = ViewerPairOffsetReadback(savedOffsetMs, enabled,
    appliedOffsetMs, busy, available, message, offsetActive, hasCorrespondence, timeline, hostText)

// The Timing panel's pair offset controls as the shared core decides and words
// them (#991). action: true turns the offset on, false off, null offers nothing.
internal data class ViewerPairOffsetView(val toggle: String, val on: Boolean, val stateDescription: String,
    val action: Boolean?, val readback: String)

internal fun ViewerPairOffsetReadback.view(): ViewerPairOffsetView {
    val view = pairOffsetReadbackView(PairOffsetReadback(savedOffsetMs, enabled, appliedOffsetMs, busy, available,
        offsetActive, hasCorrespondence, timeline, message))
    return ViewerPairOffsetView(pairOffsetToggleText(view.toggle).render(), view.on,
        pairOffsetToggleStateText(view.state).render(), view.action, pairOffsetReadbackText(view.lines, hostText).render())
}
