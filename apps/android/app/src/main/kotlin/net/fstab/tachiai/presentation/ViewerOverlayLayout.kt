package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.ViewerFeedAvailability
import net.fstab.tachiai.core.ViewerNoticesEvent
import net.fstab.tachiai.core.ViewerNoticesState
import net.fstab.tachiai.core.ViewerOverlayInput
import net.fstab.tachiai.core.render
import net.fstab.tachiai.core.scrubPreviewPlace as coreScrubPreviewPlace
import net.fstab.tachiai.core.scrubPreviewSize as coreScrubPreviewSize
import net.fstab.tachiai.core.viewerNoticePlace as coreViewerNoticePlace
import net.fstab.tachiai.core.viewerNoticeText
import net.fstab.tachiai.core.viewerNoticeTiming
import net.fstab.tachiai.core.viewerNoticesNext
import net.fstab.tachiai.core.viewerOverlayPlan as coreViewerOverlayPlan
import net.fstab.tachiai.core.viewerPaneInsets as coreViewerPaneInsets
import net.fstab.tachiai.core.viewerSheetCap as coreViewerSheetCap
import net.fstab.tachiai.core.viewerSheetWidth as coreViewerSheetWidth
import net.fstab.tachiai.core.viewerSideSheet as coreViewerSideSheet

// Whether an open panel takes space from the video or floats over it (#656).
// The shared core holds these rules (#991); this file keeps Android's names.
internal typealias ViewerPanelSpace = net.fstab.tachiai.core.ViewerPanelSpace

// The video stage fills the viewer. The basic overlay's top and bottom bars
// float over it; only a RESERVE panel resizes the stage, and then only while
// Fit is on (portrait always reserves). Rectangles are relative to the content
// origin, in pixels.
internal data class ViewerOverlayPlan(
    val stage: ViewerRect,
    val topBar: ViewerRect,
    val bottomBar: ViewerRect,
    val sheet: ViewerRect?,
    val floatingTop: Int,
    val floatingRight: Int,
    val floatingBottom: Int,
)

// Landscape panels use a right side sheet at usable widths of at least 640 dp;
// narrower landscape and portrait use a full-width bottom sheet.
internal fun viewerSideSheet(width: Int, landscape: Boolean, panelOpen: Boolean, density: Float): Boolean =
    coreViewerSideSheet(width, landscape, panelOpen, density.toDouble())

// The minimum keeps six 48 dp targets and takes precedence over 45% near the
// 640 dp threshold; it is not a strict 45% cap.
internal fun viewerSheetWidth(width: Int, landscape: Boolean, panelOpen: Boolean, density: Float,
    horizontalPadding: Int): Int = coreViewerSheetWidth(width, landscape, panelOpen, density.toDouble(), horizontalPadding)

// The scrub preview (#673): 16:9, 192 dp wide, or a third of the width on a
// narrow view, plus its padding.
internal fun scrubPreviewSize(width: Int, density: Float, horizontalPadding: Int, verticalPadding: Int): ViewerRect =
    coreScrubPreviewSize(width, density.toDouble(), horizontalPadding, verticalPadding).toViewer()

// Above the position row (rowTop), centred on the pending position (thumbX),
// 8 dp inside the bottom bar.
internal fun scrubPreviewPlace(size: ViewerRect, bar: ViewerRect, rowTop: Int, thumbX: Int, density: Float): ViewerRect =
    coreScrubPreviewPlace(size.toCore(), bar.toCore(), rowTop, thumbX, density.toDouble()).toViewer()

// A status notice: centred over the stage, 8 dp below where the top bar
// appears, at most 480 dp wide and 16 dp clear of each side.
internal fun viewerNoticePlace(stageWidth: Int, topBarHeight: Int, density: Float) =
    coreViewerNoticePlace(stageWidth, topBarHeight, density.toDouble())

// Panel content scrolls within 60% of the height and the space between bars.
internal fun viewerSheetCap(height: Int, topBarHeight: Int, bottomBarHeight: Int): Int =
    coreViewerSheetCap(height, topBarHeight, bottomBarHeight)

internal fun viewerOverlayPlan(
    width: Int,
    height: Int,
    landscape: Boolean,
    controls: Boolean,
    panel: ViewerPanelSpace?,
    fit: Boolean,
    topBarHeight: Int,
    bottomBarHeight: Int,
    sheetWidth: Int,
    sheetHeight: Int,
    sideSheet: Boolean,
): ViewerOverlayPlan {
    require(width >= 0 && height >= 0)
    val plan = coreViewerOverlayPlan(ViewerOverlayInput(width, height, landscape, controls, panel, fit, topBarHeight,
        bottomBarHeight, sheetWidth, sheetHeight, sideSheet))
    return ViewerOverlayPlan(plan.stage.toViewer(), plan.topBar.toViewer(), plan.bottomBar.toViewer(),
        plan.sheet?.toViewer(), plan.floatingTop, plan.floatingRight, plan.floatingBottom)
}

// Full status lives in the Status panel. A change shows as a brief notice
// over the video: a new pair status, or a feed becoming unavailable or ready.
// The first observation is the opening state, not a change.
internal class ViewerStatusNotices {
    private var state: ViewerNoticesState? = null

    // An owner announcement (such as "Now using Tokyo 2") stays first while it
    // is shown; generic changes in the same interval join it instead of replacing it.
    fun hold(message: String, nowMs: Long): String = next(ViewerNoticesEvent.Hold(message, nowMs)) ?: message

    fun observe(status: String?, feeds: Map<String, Boolean>, nowMs: Long? = null): String? =
        next(ViewerNoticesEvent.Observe(status, feeds.map { (name, available) -> ViewerFeedAvailability(name, available) }, nowMs))

    fun reset() { next(ViewerNoticesEvent.Reset) }

    private fun next(event: ViewerNoticesEvent): String? {
        val update = viewerNoticesNext(state, event)
        state = update.state
        return update.notice?.let { viewerNoticeText(it).render() }
    }

    companion object {
        private val timing = viewerNoticeTiming()
        val SHOWN_MS = timing.shownMs
        val FADE_MS = timing.fadeMs
    }
}

internal data class ViewerInsets(val top: Int = 0, val right: Int = 0, val bottom: Int = 0)

// A feed pane's notice and recovery content stays inside the unobscured range
// (below the visible top bar, above the transport or a bottom panel, left of a
// side panel). The pane, and its video, keeps its own bounds.
internal fun viewerPaneInsets(pane: ViewerRect, clearTop: Int, clearRight: Int, clearBottom: Int): ViewerInsets =
    coreViewerPaneInsets(pane.toCore(), clearTop, clearRight, clearBottom).let { ViewerInsets(it.top, it.right, it.bottom) }
