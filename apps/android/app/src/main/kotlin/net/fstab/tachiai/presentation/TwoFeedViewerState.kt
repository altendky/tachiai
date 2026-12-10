package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.FloatingFeedSize as CoreFloatingFeedSize
import net.fstab.tachiai.core.TwoFeedBoundsInput
import net.fstab.tachiai.core.ViewerMix
import net.fstab.tachiai.core.ViewerMixGains
import net.fstab.tachiai.core.ViewerRect as CoreViewerRect
import net.fstab.tachiai.core.twoFeedBounds as coreTwoFeedBounds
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
// overall volume.
internal data class TwoFeedMix(
    val overall: Int = 50,
    val balance: Int = 50,
    val muteA: Boolean = false,
    val muteB: Boolean = false,
) {
    init { require(viewerMixValid(core())) }
    val gainA: Float get() = gains(true).a.toFloat()
    val gainB: Float get() = gains(true).b.toFloat()
    fun gains(paired: Boolean): ViewerMixGains = viewerMixGains(core(), paired)
    fun nudge(delta: Int) = viewerMixNudge(core(), delta.toLong()).let { copy(balance = it.balance) }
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
internal data class FloatingPosition(val x: Float = 1f, val y: Float = 0f) {
    init { require(x.isFinite() && y.isFinite()) }
    fun clamped() = copy(x = x.coerceIn(0f, 1f), y = y.coerceIn(0f, 1f))
    companion object {
        fun fromPixels(left: Float, top: Float, travelX: Int, travelY: Int) = FloatingPosition(
            if (travelX > 0) left / travelX else 0f,
            if (travelY > 0) top / travelY else 0f,
        ).clamped()
    }
}

internal fun twoFeedBounds(
    width: Int,
    height: Int,
    landscape: Boolean,
    primaryA: Boolean,
    aspectA: Float = 16f / 9f,
    aspectB: Float = 16f / 9f,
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
