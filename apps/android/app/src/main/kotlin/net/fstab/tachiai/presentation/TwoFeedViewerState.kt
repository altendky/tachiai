package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.FloatingFeedSize as CoreFloatingFeedSize
import net.fstab.tachiai.core.TwoFeedBoundsInput
import net.fstab.tachiai.core.ViewerMix
import net.fstab.tachiai.core.ViewerMixGains
import net.fstab.tachiai.core.ViewerRect as CoreViewerRect
import net.fstab.tachiai.core.twoFeedBounds as coreTwoFeedBounds
import net.fstab.tachiai.core.floatingDefault
import net.fstab.tachiai.core.floatingFromDrag
import net.fstab.tachiai.core.viewerMixCentre
import net.fstab.tachiai.core.viewerMixDefault
import net.fstab.tachiai.core.viewerMixGains
import net.fstab.tachiai.core.viewerMixNudge
import net.fstab.tachiai.core.viewerMixValid
import net.fstab.tachiai.core.ViewerLine
import net.fstab.tachiai.core.render
import net.fstab.tachiai.core.viewerText
import net.fstab.tachiai.core.viewerTimingStepsMs

// Timing's Advance steps and their labels are the shared core's (#1376).
internal data class ViewerTimingStep(val milliseconds: Long) {
    val label: String get() = viewerText(ViewerLine.TimingStep(milliseconds)).render()
    companion object {
        val entries: List<ViewerTimingStep> = viewerTimingStepsMs().map(::ViewerTimingStep)
    }
}

// Presentation gains only; no provider/player knowledge or Android media volume.
// The shared core's mix (#991): a pair's provisional centre-unity profile
// retains one feed and attenuates the other; a single feed plays at the
// overall volume. The core holds the opening mix and Centre.
private val DEFAULT_MIX: ViewerMix = viewerMixDefault()

internal data class TwoFeedMix(
    val overall: Int = DEFAULT_MIX.overall,
    val balance: Int = DEFAULT_MIX.balance,
    val muteA: Boolean = DEFAULT_MIX.muteA,
    val muteB: Boolean = DEFAULT_MIX.muteB,
) {
    init { require(viewerMixValid(core())) }
    val gainA: Float get() = gains(true).a.toFloat()
    val gainB: Float get() = gains(true).b.toFloat()
    fun gains(paired: Boolean): ViewerMixGains = viewerMixGains(core(), paired)
    fun nudge(delta: Int) = viewerMixNudge(core(), delta.toLong()).let { copy(balance = it.balance) }
    fun centred() = viewerMixCentre(core()).let { copy(balance = it.balance) }
    private fun core() = ViewerMix(overall, balance, muteA, muteB)
}

internal data class ViewerRect(val left: Int, val top: Int, val width: Int, val height: Int)
internal data class TwoFeedBounds(val a: ViewerRect, val b: ViewerRect)
// The floating feed's size presets; the shared core holds their widths and names.
internal enum class FloatingFeedSize(val core: CoreFloatingFeedSize) {
    SMALL(CoreFloatingFeedSize.SMALL),
    MEDIUM(CoreFloatingFeedSize.MEDIUM),
    LARGE(CoreFloatingFeedSize.LARGE),
}
// The floating feed's default and dragged positions are the shared core's (#1495).
private val DEFAULT_FLOATING = floatingDefault()

internal data class FloatingPosition(val x: Float = DEFAULT_FLOATING.x.toFloat(), val y: Float = DEFAULT_FLOATING.y.toFloat()) {
    init { require(x.isFinite() && y.isFinite()) }
    companion object {
        fun fromPixels(left: Float, top: Float, travelX: Int, travelY: Int) =
            floatingFromDrag(left.toDouble(), top.toDouble(), travelX, travelY).let { FloatingPosition(it.x.toFloat(), it.y.toFloat()) }
    }
}

internal fun twoFeedBounds(
    width: Int,
    height: Int,
    landscape: Boolean,
    primaryA: Boolean,
    // Unknown (0) is 16:9 in the core.
    aspectA: Float = 0f,
    aspectB: Float = 0f,
    floating: FloatingPosition = FloatingPosition(),
    floatingBottom: Int = height,
    floatingRight: Int = width,
    floatingSize: FloatingFeedSize = FloatingFeedSize.MEDIUM,
    floatingTop: Int = 0,
): TwoFeedBounds {
    require(width >= 0 && height >= 0)
    // The shared core's placement (#991), in single precision as before.
    val bounds = coreTwoFeedBounds(TwoFeedBoundsInput(width, height, landscape, primaryA, aspectA.toDouble(),
        aspectB.toDouble(), floating.x.toDouble(), floating.y.toDouble(), floatingTop, floatingRight, floatingBottom,
        floatingSize.core))
    return TwoFeedBounds(bounds.a.toViewer(), bounds.b.toViewer())
}

internal fun CoreViewerRect.toViewer() = ViewerRect(left, top, width, height)
internal fun ViewerRect.toCore() = CoreViewerRect(left, top, width, height)
