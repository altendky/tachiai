package net.fstab.tachiai.feature.presentation

import net.fstab.tachiai.core.MarkAlignment
import net.fstab.tachiai.core.MarkDispatch
import net.fstab.tachiai.core.MarkReceipt
import net.fstab.tachiai.core.MarkReceiptCheck
import net.fstab.tachiai.core.markDispatch
import net.fstab.tachiai.core.markReceipt
import net.fstab.tachiai.core.markReceiptCheck
import net.fstab.tachiai.core.eventMarkNotice
import net.fstab.tachiai.core.markAlignment
import android.annotation.SuppressLint
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Rect
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.StateListDrawable
import android.os.SystemClock
import android.text.TextUtils
import android.view.Gravity
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.widget.Button
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.PopupMenu
import android.widget.ScrollView
import android.widget.SeekBar
import android.widget.TextView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.isGone
import androidx.media3.common.Player
import androidx.media3.common.VideoSize
import androidx.media3.common.util.UnstableApi
import androidx.media3.ui.PlayerView
import net.fstab.tachiai.platform.media.NativeMixedPair
import net.fstab.tachiai.platform.media.NativeEventMarks
import net.fstab.tachiai.platform.media.core
import net.fstab.tachiai.core.eventMarkNoticeText
import net.fstab.tachiai.platform.media.NativePairMember
import net.fstab.tachiai.platform.media.NativePairSkipPlan
import net.fstab.tachiai.platform.media.delayBuildLabel
import net.fstab.tachiai.platform.media.nativeLiveSkipRange
import net.fstab.tachiai.platform.media.nativeBehindLivePointMs
import net.fstab.tachiai.platform.media.nativeLivePlan
import net.fstab.tachiai.platform.media.NativeSeekOutcome
import net.fstab.tachiai.platform.media.NativeSeekPlan
import net.fstab.tachiai.R
import net.fstab.tachiai.platform.media.NativeMixedSide
import net.fstab.tachiai.platform.media.NativeQualityKind
import net.fstab.tachiai.platform.media.NativeQualityRequest
import net.fstab.tachiai.core.QualityChoiceKind
import net.fstab.tachiai.core.QualityFieldInput
import net.fstab.tachiai.core.qualityChoices
import net.fstab.tachiai.core.qualityChoicesText
import net.fstab.tachiai.core.qualityField
import net.fstab.tachiai.core.qualityFieldCapabilityText
import net.fstab.tachiai.core.qualityFieldChooseText
import net.fstab.tachiai.core.qualityFieldReadbackText
import net.fstab.tachiai.platform.media.toCore
import net.fstab.tachiai.platform.media.toNative
import net.fstab.tachiai.presentation.ViewerQualityReadback
import net.fstab.tachiai.presentation.ViewerPairOffsetReadback
import net.fstab.tachiai.presentation.view
import net.fstab.tachiai.presentation.PairOffsetCorrespondence
import net.fstab.tachiai.presentation.FloatingPosition
import net.fstab.tachiai.presentation.FloatingFeedSize
import net.fstab.tachiai.presentation.FrameTextFeed
import net.fstab.tachiai.presentation.FrameTextOverrides
import net.fstab.tachiai.presentation.FrameTextRun
import net.fstab.tachiai.presentation.frameTextEnabled
import net.fstab.tachiai.presentation.frameTextMainFeed
import net.fstab.tachiai.presentation.frameTextRun
import net.fstab.tachiai.presentation.TwoFeedMix
import net.fstab.tachiai.presentation.ViewerRect
import net.fstab.tachiai.presentation.ViewerTimingStep
import net.fstab.tachiai.presentation.ViewerOverlayPlan
import net.fstab.tachiai.presentation.ViewerPanelSpace
import net.fstab.tachiai.presentation.ViewerStatusNotices
import net.fstab.tachiai.core.ViewerPanel
import net.fstab.tachiai.core.ViewerStatus
import net.fstab.tachiai.core.ViewerTransportAction
import net.fstab.tachiai.core.ViewerTransportEvent
import net.fstab.tachiai.core.ViewerTransportState
import net.fstab.tachiai.core.ViewerTransportTarget
import net.fstab.tachiai.core.viewerTransportNext
import net.fstab.tachiai.core.viewerTransportNoticeText
import net.fstab.tachiai.core.viewerTransportShownMs
import net.fstab.tachiai.core.viewerTransportMode
import net.fstab.tachiai.core.viewerTransportOffer
import net.fstab.tachiai.core.ViewerControl
import net.fstab.tachiai.core.ViewerControls
import net.fstab.tachiai.core.ViewerControlsFeed
import net.fstab.tachiai.core.ViewerControlsInput
import net.fstab.tachiai.core.ViewerTimingSteps
import net.fstab.tachiai.core.viewerControls
import net.fstab.tachiai.core.pairAdjustment
import net.fstab.tachiai.core.pairAdjustmentText
import net.fstab.tachiai.core.ViewerFeedText
import net.fstab.tachiai.core.ViewerLine
import net.fstab.tachiai.core.ViewerStatusDetails
import net.fstab.tachiai.core.scrubTargetText
import net.fstab.tachiai.core.skipAmount
import net.fstab.tachiai.core.skipFlashText
import net.fstab.tachiai.core.transportPosition
import net.fstab.tachiai.core.viewerStatusDetailsText
import net.fstab.tachiai.core.viewerStatusLineText
import net.fstab.tachiai.core.viewerText
import net.fstab.tachiai.core.viewerPanelSpace
import net.fstab.tachiai.presentation.ViewerHiddenKey
import net.fstab.tachiai.presentation.ViewerTap
import net.fstab.tachiai.presentation.ViewerTapGesture
import net.fstab.tachiai.presentation.ViewerTransportSteps
import net.fstab.tachiai.presentation.describeTransportPosition
import net.fstab.tachiai.presentation.formatTransportPosition
import net.fstab.tachiai.presentation.startOverNotice
import net.fstab.tachiai.presentation.twoFeedBounds
import net.fstab.tachiai.presentation.viewerHiddenKey
import net.fstab.tachiai.presentation.viewerMediaSkipMs
import net.fstab.tachiai.presentation.viewerScrubStepMs
import net.fstab.tachiai.presentation.viewerSkipRefusal
import net.fstab.tachiai.presentation.viewerLiveNotice
import net.fstab.tachiai.presentation.viewerOverlayPlan
import net.fstab.tachiai.presentation.viewerPaneInsets
import net.fstab.tachiai.presentation.viewerSheetCap
import net.fstab.tachiai.presentation.viewerSheetWidth
import net.fstab.tachiai.presentation.viewerSideSheet
import kotlin.math.abs
import net.fstab.tachiai.core.render
import net.fstab.tachiai.core.FrameTextNotice
import net.fstab.tachiai.core.frameTextNoticeText

internal data class ViewerFeedRecovery(val label: String, val enabled: Boolean = true)

// Generic two-feed presentation. The caller owns lifecycle, sources and guarded playback.
@UnstableApi
// English-only debug presentation, including existing controller diagnostic
// statuses. Localization is intentionally deferred with the production viewer.
@SuppressLint("ViewConstructor", "SetTextI18n")
internal class NativePairViewer(
    context: Context,
    private val a: PlayerView,
    private val b: PlayerView,
    // Each label already names its slot ("A · ABEMA · …"); the viewer never
    // prefixes the slot letter again.
    labelA: String,
    labelB: String,
    private val pair: () -> NativeMixedPair?,
    private val onPlay: () -> Unit,
    private val onPause: () -> Unit,
    private val onRelative: (Long) -> Unit,
    private val onCatchUp: (NativeMixedSide) -> Unit,
    private val onDiagnostics: () -> Unit,
    private val onStop: () -> Unit,
    private val onLandscape: (Boolean) -> Unit,
    private val setupLabel: String = "Setup / diagnostics",
    private val statusOverride: () -> ViewerStatus? = { null },
    private val members: () -> List<NativePairMember?> = { listOf(pair()?.a, pair()?.b) },
    private val volumeRequest: (NativeMixedSide, Float) -> Boolean = { side, value -> pair()?.setVolume(side, value) == true },
    private val feedMessage: (NativeMixedSide) -> String? = { null },
    private val feedRecovery: (NativeMixedSide) -> ViewerFeedRecovery? = { null },
    private val onRecoverFeed: (NativeMixedSide) -> Unit = {},
    private val onSources: (() -> Unit)? = null,
    private val qualityState: (NativeMixedSide, NativeQualityKind) -> ViewerQualityReadback? = { _, _ -> null },
    private val onQualityOverride: (NativeMixedSide, NativeQualityKind, NativeQualityRequest?) -> Unit = { _, _, _ -> },
    private val onSaveQuality: (NativeMixedSide, NativeQualityKind) -> Unit = { _, _ -> },
    private val onResetQuality: (NativeMixedSide, NativeQualityKind) -> Unit = { _, _ -> },
    private val catchUpPlan: (NativeMixedSide) -> NativeSeekPlan = { side ->
        pair()?.catchUpPlan(side) ?: NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
    },
    private val playbackBusy: () -> Boolean = { pair()?.busy == true },
    private val onMarkedAlignment: (Long) -> NativeSeekPlan? = { delta -> onRelative(delta); null },
    private val pairOffsetState: () -> ViewerPairOffsetReadback? = { null },
    private val onPairOffsetEnabled: (Boolean) -> Unit = {},
    private val onMarkedCorrespondence: ((Long, PairOffsetCorrespondence) -> NativeSeekPlan?)? = null,
    // Skip/scrub by a relative amount, replay or live; a pair moves both feeds (#655, #660).
    private val onSkip: (Long) -> NativePairSkipPlan = { delta ->
        pair()?.seekTogether(delta) ?: NativePairSkipPlan(NativeSeekOutcome.UNAVAILABLE)
    },
    // Live (user, 2026-11-25): to the nearer live point keeping a pair's
    // offset, or each live feed to its own when one outside its window can't
    // come back that way (#660).
    private val onLive: () -> NativePairSkipPlan = {
        pair()?.goLive() ?: NativePairSkipPlan(NativeSeekOutcome.UNAVAILABLE)
    },
    // Start over moves back to the earliest feed's start, keeping a pair's
    // offset, and forgets remembered positions (#655 part 2).
    private val onStartOver: (() -> NativePairSkipPlan)? = null,
    // A view pairing a replay with a live feed (user, 2026-12-02): Start over
    // is offered while the live feed plays and moves only the replay to 0:00.
    private val startOverWithLive: Boolean = false,
    // The target feed's thumbnail above the scrub bar while choosing (#673).
    private val scrubPreviews: ViewerScrubPreviews? = null,
    // A feed's Translate text in video inputs (#664); null leaves the feature out.
    private val frameText: ((NativeMixedSide) -> FrameTextFeed?)? = null,
    selectedSlots: Set<NativeMixedSide> = NativeMixedSide.entries.toSet(),
    // Each feed's current route name for Status; null omits its line.
    private val routeStatus: (NativeMixedSide) -> String? = { null },
) : FrameLayout(context) {
    // Feed labels may change once a provider title's translation is ready (#643).
    private var labelA = labelA
    private var labelB = labelB
    // Translate text in video (#664): the in-stream choice lives only in this
    // viewer session, so reopening a stream uses the provider default.
    private val frameTextOverrides = FrameTextOverrides<NativeMixedSide>()
    private val frameTextUnavailableShown = mutableSetOf<NativeMixedSide>()
    private var frameTextRunner: FrameTextRunner? = null
    fun updateLabels(a: String, b: String) {
        labelA = a; labelB = b
        refresh()
    }
    private fun dp(value: Int) = (value * resources.displayMetrics.density).toInt()
    // The viewer's own words are the shared core's (#1376).
    private fun say(line: ViewerLine) = viewerText(line).render()
    private fun label(side: NativeMixedSide) = if (side == NativeMixedSide.A) labelA else labelB
    // Selection is independent of readiness: a selected preparing/failed feed
    // keeps its pane and recovery controls instead of promoting its sibling.
    private val selectedSides = selectedSlots.toSet()
    private val hasPairSlots = selectedSides.size == 2
    private fun selectedMembers(): List<NativePairMember?> {
        val available = members()
        return NativeMixedSide.entries.map { side -> available.getOrNull(side.ordinal).takeIf { side in selectedSides } }
    }
    private val television = isTelevision(resources.configuration)
    private var mix = TwoFeedMix()
    private var panel: String? = null
    private var fitVideo = true
    private var activeMenu: PopupMenu? = null
    private var activeMenuAnchor: View? = null
    private var panelReturnFocus: View? = null
    private var revealPress: Pair<Int, Long>? = null
    private var focusGeneration = 0L
    private val controlKeys = java.util.WeakHashMap<View, String>()
    private val panelFocus = mutableMapOf<String, String>()
    private var overlayFocus: String? = null
    private data class FocusIntent(val key: String, val panel: String?, val generation: Long)
    private var pendingFocus: FocusIntent? = null
    private var focusMutationDepth = 0
    private var restoringFocus = false
    private var focusRestoreTicket = 0L
    private var suppressedFocusPress: Pair<Int, Long>? = null
    private var requestedPlaying = false
    // What the controls showed at the last refresh (#1304).
    private var shownControls: ViewerControls? = null
    private var observedPair: NativeMixedPair? = null
    private var volumeApplied = false
    private var volumeFailed = false
    private val repeats = mutableListOf<Runnable>()
    private val liveTargets = arrayOfNulls<NativePairMember>(2)
    private data class QualityField(val side: NativeMixedSide, val kind: NativeQualityKind,
        val choose: Button, val readback: TextView, val capability: TextView, val save: Button, val reset: Button)
    private val qualityFields = mutableListOf<QualityField>()
    // Replay navigation (#655): the position, skips and scrub refer to the
    // primary feed of a pair (or the single feed); a skip moves every feed.
    // positionMs and durationMs are scrub-bar coordinates: on a live target
    // (#660) the bar is its window, durationMs is its live point and the
    // position is shown as the distance behind it. anyLive: a selected feed
    // is live, so replay-only actions such as Start over stay hidden, except
    // in a replay-and-live view (see startOverTarget).
    private data class TransportTarget(val side: NativeMixedSide, val positionMs: Long, val durationMs: Long,
        val live: Boolean = false, val anyLive: Boolean = false)
    private var transport: TransportTarget? = null
    // The shared transport controller (core viewer_transport_next): queued
    // skips and Live while this viewer's own move settles.
    private var transportState = ViewerTransportState(
        skipInFlight = false, expectedPositionMs = null, queuedSkipMs = 0L, liveQueued = false)
    private var skipStartedMs = 0L
    private var scrubbingMs: Long? = null
    private var scrubTouch = false
    private var previewTicket = 0L
    private val commitScrubTask = Runnable { commitScrub() }
    private val tapGesture = ViewerTapGesture(ViewConfiguration.getDoubleTapTimeout().toLong())
    private val deferredToggle = Runnable { tapGesture.deferredDone(); toggleControls() }
    private var lastTouchX: Float? = null
    private var startFocusPending = false
    private val hideControls = Runnable {
        if (panel == null && requestedPlaying && !overlay.hasFocus() && pendingFocus == null && scrubbingMs == null) {
            overlay.visibility = GONE; requestLayout()
        }
    }
    // Layers, bottom to top: the video stage fills the viewer; the controls
    // overlay floats over it (top bar, bottom transport and an open panel);
    // brief status notices sit above both (#656).
    private val stage = FeedStage()
    private val overlay = ControlsLayer()
    private val content = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
    private val scroller = CappedScrollView().apply {
        addView(content)
        setPadding(dp(8), dp(4), dp(8), dp(4))
        background = context.prototypeSurface(R.color.prototype_panel)
    }
    private val notices = ViewerStatusNotices()
    private val statusNotice = text("").apply {
        visibility = GONE; maxLines = 4; gravity = Gravity.CENTER
        setPadding(dp(12), dp(8), dp(12), dp(8))
        background = context.prototypeSurface(R.color.prototype_panel)
        accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
    }
    private val fadeNotice = Runnable {
        statusNotice.animate().alpha(0f).setDuration(ViewerStatusNotices.FADE_MS)
            .withEndAction { statusNotice.visibility = GONE }
    }
    private var plan: ViewerOverlayPlan? = null
    private val play = button("Play") {
        pendingMarkAlignment = null
        transportNext(ViewerTransportEvent.Reset)
        if (requestedPlaying || playbackBusy()) onPause() else onPlay()
        showControls(); refresh()
    }
    private val audioControl = button(say(ViewerLine.Audio), "Audio") { togglePanel("Audio", it) }
    private val timingControl = button(say(ViewerLine.Timing), "Timing") { togglePanel("Timing", it) }
    private val moreControl = button("⋯", "More") { showMore(it) }.apply { contentDescription = say(ViewerLine.More) }
    private val stopControl = onSources?.let { action ->
        button(say(ViewerLine.Stop), STOP_KEY) { action() }.apply {
            contentDescription = say(ViewerLine.StopDescription)
            setCompoundDrawablesRelativeWithIntrinsicBounds(R.drawable.navigation_back, 0, 0, 0)
            compoundDrawablePadding = dp(4)
            compoundDrawableTintList = ColorStateList.valueOf(context.getColor(R.color.prototype_text))
        }
    }
    private val details = text("")
    private val adjustmentLabel = text("").apply { textSize = 12f }
    private val eventMarks = NativeEventMarks()
    private var markAlignmentMessage: MarkAlignment? = null
    private var markGeneration = 0L
    private class MarkAlignmentReceipt(val owner: NativeMixedPair, val generation: Long,
        val revision: Long, val deltaMs: Long) {
        var accepted = false
        var attempt: Any? = null
    }
    private var pendingMarkAlignment: MarkAlignmentReceipt? = null
    private val markResult = text("").apply { textSize = 12f }
    private var shownPairOffset: ViewerPairOffsetReadback? = null
    private var shownPairOffsetOwner: NativeMixedPair? = null
    private val pairOffsetToggle = button("Offset: Off", "pair-offset") { requestPairOffset() }.apply {
        id = View.generateViewId()
        contentDescription = say(ViewerLine.PairOffsetDescription(labelA, labelB, text.toString()))
    }
    private val pairOffsetReadback = text("").apply { textSize = 12f }
    private val pairOffsetControls = LinearLayout(context).apply {
        orientation = LinearLayout.VERTICAL
        addView(pairOffsetToggle)
        addView(pairOffsetReadback)
        visibility = GONE
    }
    private val markButtons = NativeMixedSide.entries.map { side ->
        button("Mark", "mark:${side.name}") { markEvent(side) }.apply {
            id = View.generateViewId()
            contentDescription = say(ViewerLine.MarkDescription(label(side)))
        }
    }
    private val volume = SeekBar(context).apply { max = 100; progress = mix.overall; minimumHeight = dp(48) }
    private val balance = SeekBar(context).apply { max = 100; progress = mix.balance }
    private val volumeLabel = text("")
    private val mixLabel = text("")
    private val muteA = button("", "mute:A") { changeMix(mix.copy(muteA = !mix.muteA)) }
    private val muteB = button("", "mute:B") { changeMix(mix.copy(muteB = !mix.muteB)) }
    private val advanceA = timingButtons(true)
    private val advanceB = timingButtons(false)
    private val fit = button("", "fit") { fitVideo = !fitVideo; updateLabels(); showControls() }.apply {
        contentDescription = say(ViewerLine.FitVideoDescription)
    }
    // Each live feed's own Back to live (catch-up), which breaks a pair's
    // offset. It is in More (user, 2026-11-25); this is whether the action
    // shown there can run for the member it was shown for.
    private val backToLiveEnabled = BooleanArray(2)
    // Live (user, 2026-11-25): to the right of 1 min ⏩. It skips to the right
    // end, so a pair moves together until the nearer feed is live, keeping
    // its offset. Dimmed, but still focusable, once the view is live.
    private var liveAtEdge = false
    private val liveButton = button(say(ViewerLine.Live), "live") { goLive() }.apply {
        id = View.generateViewId(); maxLines = 1
        contentDescription = say(ViewerLine.Live)
        visibility = GONE
    }
    // The top bar holds Stop and the secondary controls; the bottom area the
    // position row (#655, live #660) and the transport.
    private val topBar = LinearLayout(context).apply {
        gravity = Gravity.CENTER_VERTICAL; setPadding(dp(8), dp(8), dp(8), dp(8))
        background = overlayScrim()
        stopControl?.let { addView(it, LinearLayout.LayoutParams(-2, -2)) }
        addView(View(context), LinearLayout.LayoutParams(0, 0, 1f))
        listOf(audioControl, timingControl, moreControl).forEach { control ->
            addView(control, LinearLayout.LayoutParams(-2, -2).apply { marginStart = dp(4) })
        }
    }
    // Position row (#655): the target feed's title, elapsed / total (or the
    // distance behind live, #660) and a scrub bar. Hidden when nothing can skip.
    private val positionTitle = text("").apply {
        textSize = 12f; setTextColor(OVERLAY_TEXT); maxLines = 1; ellipsize = TextUtils.TruncateAt.END
    }
    private val positionTime = text("").apply { textSize = 12f; setTextColor(OVERLAY_TEXT) }
    private val scrub = SeekBar(context).apply {
        id = View.generateViewId(); max = 1; minimumHeight = dp(48)
        contentDescription = say(ViewerLine.PlaybackPosition)
        progressTintList = ColorStateList.valueOf(context.getColor(R.color.prototype_primary))
        thumbTintList = progressTintList
    }
    // Scrub preview (#673): the target tile, above the scrub bar at the
    // pending position. Hidden when there is none; scrubbing is unchanged.
    private val scrubPreview = ImageView(context).apply {
        scaleType = ImageView.ScaleType.FIT_XY
        setPadding(dp(2), dp(2), dp(2), dp(2))
        background = GradientDrawable().apply {
            setColor(Color.BLACK); setStroke(dp(2), OVERLAY_TEXT); cornerRadius = dp(4).toFloat()
        }
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        visibility = GONE
    }
    private val positionRow = LinearLayout(context).apply {
        orientation = LinearLayout.VERTICAL
        addView(LinearLayout(context).apply {
            gravity = Gravity.CENTER_VERTICAL; setPadding(dp(8), 0, dp(8), 0)
            addView(positionTitle, LinearLayout.LayoutParams(0, -2, 1f))
            addView(positionTime, LinearLayout.LayoutParams(-2, -2).apply { marginStart = dp(8) })
        }, LinearLayout.LayoutParams(-1, -2))
        addView(scrub, LinearLayout.LayoutParams(-1, dp(48)))
        visibility = GONE
    }
    // ⏪ 1 min, ⏪ 10 s, Play/Pause, 10 s ⏩, 1 min ⏩.
    private val skipButtons = listOf(-ViewerTransportSteps.LONG_MS, -ViewerTransportSteps.SHORT_MS,
        ViewerTransportSteps.SHORT_MS, ViewerTransportSteps.LONG_MS).map { delta ->
        button(say(ViewerLine.SkipButton(delta)), "skip:$delta") { requestSkip(delta, flash = false); showControls() }.apply {
            id = View.generateViewId(); maxLines = 1
            contentDescription = say(ViewerLine.SkipDescription(delta))
            val icon = context.getDrawable(if (delta < 0) R.drawable.transport_rewind else R.drawable.transport_fast_forward)
            icon?.setBounds(0, 0, dp(18), dp(18))
            setCompoundDrawablesRelative(if (delta < 0) icon else null, null, if (delta < 0) null else icon, null)
            compoundDrawablePadding = dp(2)
            compoundDrawableTintList = ColorStateList.valueOf(context.getColor(R.color.prototype_text))
            visibility = GONE
        }
    }
    private val transportRow = TransportRow().apply {
        gravity = Gravity.CENTER
        listOf(skipButtons[0], skipButtons[1], play, skipButtons[2], skipButtons[3], liveButton).forEachIndexed { index, control ->
            addView(control, LinearLayout.LayoutParams(0, -2, 1f).apply { if (index > 0) marginStart = dp(4) })
        }
    }
    private val bottomBar = LinearLayout(context).apply {
        orientation = LinearLayout.VERTICAL; setPadding(dp(8), dp(8), dp(8), dp(8))
        background = overlayScrim()
        addView(positionRow, LinearLayout.LayoutParams(-1, -2))
        addView(transportRow, LinearLayout.LayoutParams(-2, -2).apply { gravity = Gravity.CENTER_HORIZONTAL })
    }

    init {
        timingControl.visibility = if (hasPairSlots) VISIBLE else GONE
        timingControl.isEnabled = hasPairSlots
        for (index in advanceA.indices) {
            advanceA[index].nextFocusDownId = advanceB[index].id
            advanceB[index].nextFocusUpId = advanceA[index].id
        }
        advanceA.last().nextFocusRightId = markButtons[0].id
        advanceB.last().nextFocusRightId = markButtons[1].id
        markButtons[0].nextFocusLeftId = advanceA.last().id
        markButtons[1].nextFocusLeftId = advanceB.last().id
        markButtons[0].nextFocusDownId = markButtons[1].id
        markButtons[1].nextFocusUpId = markButtons[0].id
        markButtons[1].nextFocusDownId = pairOffsetToggle.id
        pairOffsetToggle.nextFocusUpId = markButtons[1].id
        setBackgroundColor(Color.BLACK)
        if (television) { isFocusable = true; isFocusableInTouchMode = true }
        // Consume empty-area taps here rather than passing them to the hidden
        // provider page. Child controls and pane gestures keep their handlers.
        setOnClickListener { videoTap() }
        ViewCompat.setOnApplyWindowInsetsListener(this) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom); insets
        }
        play.minWidth = dp(96)
        addView(stage)
        addView(overlay)
        addView(statusNotice)
        overlay.addView(scroller)
        overlay.addView(topBar)
        overlay.addView(bottomBar)
        overlay.addView(scrubPreview)
        scroller.visibility = GONE
        volume.contentDescription = say(ViewerLine.OverallDescription)
        balance.contentDescription = say(ViewerLine.MixDescription(labelA, labelB))
        volume.progressTintList = ColorStateList.valueOf(context.getColor(R.color.prototype_primary))
        volume.thumbTintList = volume.progressTintList
        balance.progressTintList = ColorStateList.valueOf(context.getColor(R.color.prototype_secondary))
        balance.thumbTintList = balance.progressTintList
        remoteControl(volume, "volume"); remoteControl(balance, "balance")
        fun listener(action: (Int) -> Unit) = object : SeekBar.OnSeekBarChangeListener {
            override fun onProgressChanged(bar: SeekBar, value: Int, user: Boolean) { if (user) action(value) }
            override fun onStartTrackingTouch(bar: SeekBar) { removeCallbacks(hideControls) }
            override fun onStopTrackingTouch(bar: SeekBar) { showControls() }
        }
        volume.setOnSeekBarChangeListener(listener { changeMix(mix.copy(overall = it)) })
        balance.setOnSeekBarChangeListener(listener { changeMix(mix.copy(balance = it)) })
        setUpScrub()
        updateLabels()
    }

    // Touch drags and commits on release; Left/Right (hold to speed up) and
    // accessibility adjustments commit on Select or after a short idle.
    private fun setUpScrub() {
        remoteControl(scrub, "scrub")
        val focusBase = scrub.onFocusChangeListener
        scrub.onFocusChangeListener = View.OnFocusChangeListener { view, focused ->
            focusBase?.onFocusChange(view, focused)
            if (!focused && scrubbingMs != null && !scrubTouch) commitScrub()
        }
        scrub.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onProgressChanged(bar: SeekBar, value: Int, user: Boolean) {
                if (!user || transport == null) return
                if (scrubTouch) showScrub(value * 1_000L) else updateScrub(value * 1_000L)
            }
            override fun onStartTrackingTouch(bar: SeekBar) {
                scrubTouch = true; removeCallbacks(hideControls); removeCallbacks(commitScrubTask)
                showScrub(bar.progress * 1_000L)
            }
            override fun onStopTrackingTouch(bar: SeekBar) { scrubTouch = false; commitScrub() }
        })
        scrub.setOnKeyListener { _, code, event ->
            val target = transport ?: return@setOnKeyListener false
            when (code) {
                KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_DPAD_RIGHT -> {
                    if (event.action == KeyEvent.ACTION_DOWN) {
                        val step = viewerScrubStepMs((event.eventTime - event.downTime).coerceAtLeast(0), target.durationMs)
                        val base = scrubbingMs ?: target.positionMs
                        updateScrub((base + if (code == KeyEvent.KEYCODE_DPAD_RIGHT) step else -step)
                            .coerceIn(0, target.durationMs))
                    }
                    true
                }
                KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER,
                KeyEvent.KEYCODE_BUTTON_A -> {
                    if (scrubbingMs == null) return@setOnKeyListener false
                    if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) commitScrub()
                    true
                }
                else -> false
            }
        }
    }
    private fun showScrub(ms: Long) {
        val target = transport ?: return
        scrubbingMs = ms.coerceIn(0, target.durationMs)
        positionTime.text = scrubTarget(checkNotNull(scrubbingMs), target)
        requestPreview(target.side, checkNotNull(scrubbingMs), target.durationMs)
    }
    private fun requestPreview(side: NativeMixedSide, positionMs: Long, durationMs: Long) {
        val previews = scrubPreviews ?: return
        val ticket = ++previewTicket
        previews.request(side, positionMs, durationMs) { image ->
            if (ticket != previewTicket || scrubbingMs == null) return@request
            if (image == null) hidePreview()
            else { scrubPreview.setImageBitmap(image); scrubPreview.visibility = VISIBLE }
            overlay.requestLayout()
        }
        overlay.requestLayout()
    }
    private fun hidePreview() {
        if (scrubPreview.visibility != GONE) { scrubPreview.visibility = GONE; scrubPreview.setImageDrawable(null) }
    }
    private fun updateScrub(ms: Long) {
        val target = transport ?: return
        showScrub(ms)
        scrub.progress = (checkNotNull(scrubbingMs) / 1_000).toInt()
        ViewCompat.setStateDescription(scrub, describeTransportPosition(checkNotNull(scrubbingMs), target.durationMs, target.live))
        removeCallbacks(hideControls); removeCallbacks(commitScrubTask)
        postDelayed(commitScrubTask, ViewerTransportSteps.SCRUB_COMMIT_IDLE_MS)
    }
    private fun cancelScrub() {
        removeCallbacks(commitScrubTask)
        scrubbingMs = null; scrubTouch = false
        previewTicket++; hidePreview(); scrubPreviews?.stop()
    }
    // A scrub is a skip by the distance from the target feed's current position.
    private fun commitScrub() {
        val chosen = scrubbingMs ?: return
        val shown = transport
        cancelScrub()
        val target = transportTarget()
        if (target != null && isAttachedToWindow && isShown)
            requestSkip(rebaseScrub(chosen, shown, target) - target.positionMs, flash = false)
        if (!overlay.isGone) showControls()
    }
    // A live bar's coordinates move with its window, so a pending choice keeps
    // its distance behind the live point rather than its bar position (#660).
    private fun rebaseScrub(ms: Long, from: TransportTarget?, to: TransportTarget): Long =
        if (from != null && from.live && to.live && from.side == to.side)
            (ms + to.durationMs - from.durationMs).coerceIn(0, to.durationMs)
        else ms
    // The target feed: the primary feed of a pair, otherwise the other feed if
    // the primary is unavailable. A live feed's bar spans what its window holds,
    // up to its live point (#660). While a selected live feed can't skip (not
    // seekable, or no live point or content clock), there is no transport and
    // the view keeps only LIVE / Back to live.
    private fun transportTarget(): TransportTarget? {
        val available = selectedMembers()
        val targets = mutableMapOf<NativeMixedSide, TransportTarget>()
        var anyLive = false
        for (side in selectedSides) {
            if (feedMessage(side) != null) continue
            val snapshot = available.getOrNull(side.ordinal)?.let { runCatching { it.timingSnapshot() }.getOrNull() } ?: continue
            if (snapshot.live || snapshot.dynamic) {
                anyLive = true
                val range = nativeLiveSkipRange(snapshot)?.takeIf { snapshot.seekable } ?: return null
                targets[side] = TransportTarget(side, range.positionMs.coerceIn(0, range.liveMs), range.liveMs, live = true)
                continue
            }
            val position = snapshot.positionMs
            val duration = snapshot.durationMs
            if (position != null && duration != null && duration > 0)
                targets[side] = TransportTarget(side, position.coerceIn(0, duration), duration)
        }
        val primary = if (hasPairSlots) stage.primarySide else selectedSides.firstOrNull() ?: return null
        val side = (listOf(primary) + NativeMixedSide.entries).firstOrNull { it in targets } ?: return null
        return targets.getValue(side).copy(anyLive = anyLive)
    }
    // Start over's feed: in a replay view the transport target while no feed
    // is live; in a replay-and-live view the replay itself, which alone moves
    // to 0:00 (user, 2026-12-02), even while the live feed can't skip.
    private fun startOverTarget(): TransportTarget? {
        if (!startOverWithLive) return transportTarget()?.takeIf { !it.anyLive }
        val available = selectedMembers()
        return NativeMixedSide.entries.filter { it in selectedSides && feedMessage(it) == null }.firstNotNullOfOrNull { side ->
            val snapshot = available.getOrNull(side.ordinal)?.let { runCatching { it.timingSnapshot() }.getOrNull() }
            val position = snapshot?.positionMs
            val duration = snapshot?.durationMs
            if (snapshot == null || snapshot.live || snapshot.dynamic || position == null || duration == null || duration <= 0) null
            else TransportTarget(side, position.coerceIn(0, duration), duration)
        }
    }
    // While a delay builds (#618) the pair is busy, but Pause, Back to live,
    // Live or a skip cancels the build instead of waiting, and a Timing step
    // adjusts it.
    private fun delayBuilding() = pair()?.delayBuild != null
    private fun adjustmentBusy() = playbackBusy() && !delayBuilding()
    // A skip settles while this viewer's pair skip holds both feeds, and until
    // the moved feeds stop buffering at their new position. A single feed seeks
    // without a hold, so a second skip during that buffering would otherwise be
    // refused as unavailable (#660). Bounded like the pair hold.
    private fun skipSettling(): Boolean {
        if (SystemClock.uptimeMillis() - skipStartedMs >= SKIP_SETTLE_LIMIT_MS) return false
        return playbackBusy() || selectedMembers().any { member ->
            member != null && runCatching { member.timingSnapshot() }.getOrNull()?.state == Player.STATE_BUFFERING
        }
    }
    private fun skipDispatched(movedMs: Long?) {
        skipStartedMs = SystemClock.uptimeMillis(); transportNext(ViewerTransportEvent.Moved(movedMs))
    }
    // The controller's next action; its notice is shown here.
    private fun transportNext(event: ViewerTransportEvent): ViewerTransportAction? {
        val update = viewerTransportNext(transportState, event)
        transportState = update.state
        update.notice?.let { showNotice(viewerTransportNoticeText(it).render()) }
        return update.action
    }
    private fun moveSettling(): Boolean = transportState.skipInFlight && skipSettling()
    private fun TransportTarget.core() = ViewerTransportTarget(positionMs, durationMs, live, anyLive)
    // Keys, gestures and buttons all skip here. While this viewer's own skip
    // is settling, further presses add up and run next.
    private fun requestSkip(deltaMs: Long, flash: Boolean) {
        if (!isAttachedToWindow || visibility != VISIBLE) return
        val target = transportTarget() ?: return
        when (val action = transportNext(
            ViewerTransportEvent.Skip(deltaMs, flash, target.core(), moveSettling(), adjustmentBusy()))) {
            is ViewerTransportAction.Flash -> flashPosition(action.flash.deltaMs, action.flash.positionMs, target)
            is ViewerTransportAction.Skip -> dispatchSkip(action.deltaMs, action.flash, target)
            else -> {}
        }
    }
    private fun dispatchSkip(deltaMs: Long, flash: Boolean, target: TransportTarget) {
        val plan = runCatching { onSkip(deltaMs) }.getOrElse { NativePairSkipPlan(NativeSeekOutcome.UNAVAILABLE) }
        if (plan.outcome == NativeSeekOutcome.REQUESTED || plan.outcome == NativeSeekOutcome.CLAMPED) {
            val moved = plan.targets.firstOrNull { it.side == target.side }?.targetMs ?: (target.positionMs + plan.movementMs)
            skipDispatched(moved)
            if (flash) flashPosition(plan.movementMs, moved, target)
        } else viewerSkipRefusal(plan, deltaMs > 0, hasPairSlots)?.let(::showNotice)
        refresh()
    }
    // Live (user, 2026-11-25): to the right end, so a pair moves together
    // until the nearer feed is live and keeps its offset. A feed outside its
    // window is brought back, keeping the offset when the shared move can,
    // otherwise moving each live feed to its own live point; a notice says
    // which (#660). Pressed while a skip settles, it runs next. A single live
    // feed without a transport (no stable live point) uses Back to live.
    private fun goLive() {
        if (!isAttachedToWindow || visibility != VISIBLE) return
        showControls()
        val target = transportTarget()
        val side = NativeMixedSide.entries.singleOrNull { it in selectedSides && liveTargets[it.ordinal] != null }
            ?.takeIf { !hasPairSlots }
        when (transportNext(ViewerTransportEvent.Live(target?.core(), liveAtEdge && !delayBuilding(),
            moveSettling(), adjustmentBusy(), side?.core()))) {
            ViewerTransportAction.Live -> target?.let(::dispatchLive)
            is ViewerTransportAction.BackToLive -> side?.let(::requestBackToLive)
            ViewerTransportAction.Refresh -> refresh()
            else -> {}
        }
    }
    private fun dispatchLive(target: TransportTarget) {
        val plan = runCatching { onLive() }.getOrElse { NativePairSkipPlan(NativeSeekOutcome.UNAVAILABLE) }
        if (plan.outcome == NativeSeekOutcome.REQUESTED || plan.outcome == NativeSeekOutcome.CLAMPED) {
            skipDispatched(plan.targets.firstOrNull { it.side == target.side }?.targetMs ?: target.positionMs)
            viewerLiveNotice(plan, hasPairSlots)?.let(::showNotice)
        } else viewerSkipRefusal(plan, forward = true, pair = hasPairSlots, live = true)?.let(::showNotice)
        refresh()
    }
    // Whether Live would move nothing: the view is already within the LIVE
    // margin of the nearer feed's live point.
    private fun atLiveEdge(target: TransportTarget?): Boolean {
        if (target == null) {
            val member = NativeMixedSide.entries.firstNotNullOfOrNull { liveTargets[it.ordinal] } ?: return false
            val behind = runCatching { member.timingSnapshot() }.getOrNull()?.let(::nativeBehindLivePointMs) ?: return false
            return behind <= ViewerTransportSteps.LIVE_EDGE_MS
        }
        val available = selectedMembers()
        val feeds = selectedSides.associateWith { side ->
            available.getOrNull(side.ordinal)?.let { runCatching { it.timingSnapshot() }.getOrNull() }
        }
        val plan = nativeLivePlan(feeds)
        return plan.limitedAtLive && plan.keepsOffset && plan.movementMs <= ViewerTransportSteps.LIVE_EDGE_MS
    }
    private fun startOver() {
        if (!isAttachedToWindow || visibility != VISIBLE) return
        val action = onStartOver ?: return
        val target = startOverTarget()
        if (transportNext(ViewerTransportEvent.StartOver(target != null, playbackBusy())) != ViewerTransportAction.StartOver ||
            target == null) return
        cancelScrub()
        // The scrub bar follows the transport target, which may be the live feed.
        val shownSide = if (startOverWithLive) transportTarget()?.side else target.side
        val plan = runCatching { action() }.getOrElse { NativePairSkipPlan(NativeSeekOutcome.UNAVAILABLE) }
        val moved = plan.targets.firstOrNull { it.side == target.side }?.targetMs
        if (plan.outcome == NativeSeekOutcome.REQUESTED || plan.outcome == NativeSeekOutcome.CLAMPED)
            skipDispatched(plan.targets.firstOrNull { it.side == shownSide }?.targetMs)
        startOverNotice(plan, moved, target.durationMs, hasPairSlots)?.let(::showNotice)
        refresh()
    }
    // "→ 1:42:10 / 3:24:00", or "→ −1:35" or "→ LIVE" on a live feed.
    private fun scrubTarget(ms: Long, target: TransportTarget) =
        scrubTargetText(transportPosition(ms, target.durationMs, target.live)).render()
    private fun flashPosition(deltaMs: Long, positionMs: Long, target: TransportTarget) =
        showNotice(skipFlashText(skipAmount(deltaMs), transportPosition(positionMs, target.durationMs, target.live)).render())
    // A remote fast-forward/rewind from the media session; false when nothing can skip.
    fun remoteSkip(deltaMs: Long): Boolean {
        if (transportTarget() == null) return false
        requestSkip(deltaMs, flash = overlay.isGone)
        return true
    }
    // Phone video taps: a single tap shows or hides the overlay; a double tap
    // on either half skips while skipping is available (#655).
    private fun videoTap() {
        val x = lastTouchX
        lastTouchX = null
        val tap = if (x == null || television) ViewerTap.TOGGLE_NOW
            else tapGesture.tap(SystemClock.uptimeMillis(), x, width, transportTarget() != null)
        removeCallbacks(deferredToggle)
        when (tap) {
            ViewerTap.TOGGLE_NOW -> toggleControls()
            ViewerTap.DEFER_TOGGLE -> postDelayed(deferredToggle, ViewConfiguration.getDoubleTapTimeout().toLong())
            ViewerTap.SKIP_BACK -> requestSkip(-ViewerTransportSteps.SHORT_MS, flash = overlay.isGone)
            ViewerTap.SKIP_FORWARD -> requestSkip(ViewerTransportSteps.SHORT_MS, flash = overlay.isGone)
        }
    }

    // A dark translucent band, with light text, keeps the bars legible over any
    // video in both themes. Buttons keep their own surfaces and focus outlines.
    private fun overlayScrim() = ColorDrawable(OVERLAY_SCRIM)
    private fun panelSpace(value: String?) = when (value) {
        // The shared core decides which panels keep their own space (#991).
        "Timing" -> viewerPanelSpace(ViewerPanel.TIMING)
        "Quality" -> viewerPanelSpace(ViewerPanel.QUALITY)
        null -> null
        "Audio" -> viewerPanelSpace(ViewerPanel.AUDIO)
        else -> viewerPanelSpace(ViewerPanel.STATUS)
    }
    private fun viewerPanel(value: String) = when (value) {
        "Timing" -> ViewerPanel.TIMING
        "Quality" -> ViewerPanel.QUALITY
        "Audio" -> ViewerPanel.AUDIO
        else -> ViewerPanel.STATUS
    }
    private fun text(value: String) = TextView(context).apply {
        text = value; setTextColor(context.getColor(R.color.prototype_text)); textSize = 14f
    }
    private fun button(value: String, key: String = value, action: (Button) -> Unit) = Button(context).apply {
        text = value; textSize = 12f; isAllCaps = false; minHeight = dp(48); minWidth = dp(48)
        setPadding(dp(4), 0, dp(4), 0); setOnClickListener {
            if (!isEnabled || !isShown || !isAttachedToWindow) return@setOnClickListener
            rememberControlFocus()
            invalidateFocusIntent()
            action(this)
        }
        stylePrototypeControl()
        remoteControl(this, key)
    }
    private fun remoteControl(control: View, key: String = control.contentDescription?.toString().orEmpty()) {
        controlKeys[control] = key
        control.onFocusChangeListener = View.OnFocusChangeListener { _, focused ->
            if (focused) {
                removeCallbacks(hideControls)
                // Android can relocate focus after the disabling refresh has
                // returned. Navigation/touch/click clear intent before focus
                // moves; an unsolicited gain must not authorize fallback Select.
                if (focusMutationDepth == 0 && !restoringFocus && pendingFocus == null) {
                    invalidateFocusIntent()
                    rememberControlFocus()
                }
            } else cancelRepeats()
        }
        if (!television) return
        control.isFocusableInTouchMode = true
        control.foreground = StateListDrawable().apply {
            addState(intArrayOf(android.R.attr.state_focused), GradientDrawable().apply {
                setColor(Color.TRANSPARENT)
                setStroke(dp(3).coerceAtLeast(1), context.getColor(R.color.prototype_text))
                cornerRadius = dp(8).toFloat()
            })
            addState(intArrayOf(), ColorDrawable(Color.TRANSPARENT))
        }
    }
    private fun rememberControlFocus() {
        val focused = findFocus() ?: return
        val key = controlKeys[focused] ?: return
        // Revealing never lands on Stop: a reflexive Select must not ask to stop.
        if (key == STOP_KEY) return
        var ancestor = focused.parent
        while (ancestor is View && ancestor !== content) ancestor = ancestor.parent
        if (ancestor === content && panel != null) panelFocus[checkNotNull(panel)] = key
        else overlayFocus = key
    }
    private fun invalidateFocusIntent() {
        focusGeneration++
        focusRestoreTicket++
        pendingFocus = null
    }
    private fun findControl(key: String): View? = controlKeys.entries.firstOrNull {
        it.value == key && it.key.isAttachedToWindow && it.key.isShown
    }?.key
    private fun restoreRemoteFocus(preferred: View? = play, key: String? = null, pending: FocusIntent? = null) {
        // Preserve real keyboard/remote focus on every form factor. Initial TV
        // focus retains its existing behavior; touch alone never creates intent.
        if (!television && isInTouchMode && key == null && !overlay.hasFocus()) return
        val generation = focusGeneration
        val scope = panel
        val ticket = ++focusRestoreTicket
        post {
            if (generation != focusGeneration || ticket != focusRestoreTicket || scope != panel ||
                !isAttachedToWindow || !isShown || overlay.isGone || activeMenu != null) return@post
            val target = if (key != null && key != STOP_KEY) findControl(key) else preferred
            if (pending != null && (pendingFocus != pending || target?.isEnabled != true)) return@post
            restoringFocus = true
            try {
                fun focus(view: View?): Boolean = view?.isShown == true && view.isEnabled && view.isFocusable && view.requestFocus()
                if (focus(target)) {
                    // Keep the semantic owner until a real click, navigation,
                    // touch or scope change supersedes it. Android may deliver
                    // another fallback focus gain after this restore task.
                    rememberControlFocus()
                    return@post
                }
                if (pending != null) return@post
                if (focus(play)) return@post
                // Never fall back to Stop: a reflexive Select must not ask to stop.
                for (bar in listOf(transportRow, topBar))
                    for (index in 0 until bar.childCount) bar.getChildAt(index).takeIf { controlKeys[it] != STOP_KEY }
                        ?.let { if (focus(it)) return@post }
            } finally {
                restoringFocus = false
            }
        }
    }
    private fun focusedPaneRecovery(): Boolean {
        val focused = findFocus() as? Button ?: return false
        return controlKeys[focused]?.startsWith("recovery:") == true && focused.isEnabled && focused.isShown
    }
    private fun remoteKey(code: Int) = code in setOf(KeyEvent.KEYCODE_DPAD_UP, KeyEvent.KEYCODE_DPAD_DOWN,
        KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_DPAD_RIGHT, KeyEvent.KEYCODE_DPAD_CENTER,
        KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER, KeyEvent.KEYCODE_BUTTON_A)

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val press = event.keyCode to event.downTime
        if (suppressedFocusPress == press) {
            if (event.action == KeyEvent.ACTION_UP || event.isCanceled) suppressedFocusPress = null
            return true
        }
        // Fast-forward/rewind skip 10 s on every form factor (#655, live #660).
        // Unhandled presses (nothing can skip) continue to the foreground media session.
        viewerMediaSkipMs(event.keyCode)?.let { delta ->
            if (!isShown || transportTarget() == null) return super.dispatchKeyEvent(event)
            if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) requestSkip(delta, flash = overlay.isGone)
            return true
        }
        val activation = event.keyCode in setOf(KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER,
            KeyEvent.KEYCODE_NUMPAD_ENTER, KeyEvent.KEYCODE_BUTTON_A, KeyEvent.KEYCODE_SPACE)
        if (activation && pendingFocus != null) {
            val intent = checkNotNull(pendingFocus)
            val target = findControl(intent.key)
            if (target?.isEnabled != true || !target.isFocused) {
                if (event.action == KeyEvent.ACTION_DOWN) suppressedFocusPress = press
                if (target?.isEnabled == true) restoreRemoteFocus(key = intent.key, pending = intent)
                return true
            }
        }
        if (event.action == KeyEvent.ACTION_DOWN && event.keyCode in setOf(KeyEvent.KEYCODE_DPAD_UP,
                KeyEvent.KEYCODE_DPAD_DOWN, KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_DPAD_RIGHT, KeyEvent.KEYCODE_TAB)) {
            invalidateFocusIntent()
            if (!overlay.isGone) startFocusPending = false
        }
        if (event.action == KeyEvent.ACTION_DOWN && !overlay.isGone && (activation || remoteKey(event.keyCode)))
            startFocusPending = false
        if (television && isShown && remoteKey(event.keyCode)) {
            if (revealPress == press) {
                if (event.action == KeyEvent.ACTION_UP) revealPress = null
                return true
            }
            if (event.action == KeyEvent.ACTION_DOWN && overlay.isGone) return hiddenOverlayKey(event, press, activation)
            if (event.action == KeyEvent.ACTION_UP || event.isCanceled) cancelRepeats()
            if (event.action == KeyEvent.ACTION_DOWN) removeCallbacks(hideControls)
        }
        return super.dispatchKeyEvent(event)
    }
    // A remote key while the basic overlay is hidden. While skipping is
    // available (replay or live, #660), Left/Right skip 10 s with a brief
    // position flash and keep the overlay hidden (#655); Select reveals it on
    // Play/Pause and other keys on the last control. The press's repeats and release are consumed either way.
    private fun hiddenOverlayKey(event: KeyEvent, press: Pair<Int, Long>, activation: Boolean): Boolean {
        // A feed pane's Retry/Go live is already shown while the overlay is
        // hidden; Select on it acts, as one tap does (#559).
        if (activation && focusedPaneRecovery()) return super.dispatchKeyEvent(event)
        revealPress = press
        when (viewerHiddenKey(event.keyCode, transportTarget() != null)) {
            ViewerHiddenKey.SKIP_BACK -> requestSkip(-ViewerTransportSteps.SHORT_MS, flash = true)
            ViewerHiddenKey.SKIP_FORWARD -> requestSkip(ViewerTransportSteps.SHORT_MS, flash = true)
            ViewerHiddenKey.REVEAL_ON_PLAY -> { showControls(); restoreRemoteFocus(play) }
            ViewerHiddenKey.REVEAL -> { showControls(); restoreRemoteFocus(key = overlayFocus) }
        }
        return true
    }
    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        if (event.actionMasked == MotionEvent.ACTION_DOWN) { invalidateFocusIntent(); startFocusPending = false }
        // Taps are handled during the release; their side picks a skip direction.
        if (event.actionMasked == MotionEvent.ACTION_DOWN || event.actionMasked == MotionEvent.ACTION_UP) lastTouchX = event.x
        return super.dispatchTouchEvent(event)
    }
    override fun onWindowFocusChanged(hasWindowFocus: Boolean) {
        super.onWindowFocusChanged(hasWindowFocus)
        if (!hasWindowFocus) { invalidateFocusIntent(); cancelRepeats(); revealPress = null }
    }
    private fun row(vararg views: View) = LinearLayout(context).apply {
        views.forEach { addView(it, LinearLayout.LayoutParams(0, -2, 1f)) }
    }
    // A busy step is dimmed; while a delay builds, its state says whether this
    // row's steps add to the build or reduce it (#618).
    private fun refreshTimingStep(control: View, steps: ViewerTimingSteps) {
        control.isEnabled = steps.enabled
        control.alpha = if (steps.dimmed) 0.5f else 1f
        ViewCompat.setStateDescription(control, steps.state?.render())
    }
    private fun refreshControl(view: TextView, control: ViewerControl) {
        view.visibility = if (control.visible) VISIBLE else GONE
        view.isEnabled = control.enabled
        view.text = control.label.render()
        ViewCompat.setStateDescription(view, control.state?.render())
    }
    // What the shared core's control rules take (#1304). Back to live is
    // offered for each live feed shown at the last refresh, and enabled while
    // that feed can still move to its live point.
    private fun controlsInput(current: NativeMixedPair?, available: List<NativePairMember?>, holdingSkip: Boolean,
        canMark: Boolean): ViewerControlsInput {
        fun feed(side: NativeMixedSide): ViewerControlsFeed {
            val shown = liveTargets[side.ordinal]?.takeIf { side in selectedSides }
            return ViewerControlsFeed(ready = available.getOrNull(side.ordinal) != null,
                label = if (side == NativeMixedSide.A) labelA else labelB,
                marked = if (side == NativeMixedSide.A) eventMarks.markedA else eventMarks.markedB,
                backToLiveShown = shown != null,
                backToLiveEnabled = shown != null && backToLiveEnabled[side.ordinal] && liveMember(side) === shown &&
                    currentCatchUpPlan(side, shown).outcome == NativeSeekOutcome.REQUESTED)
        }
        return ViewerControlsInput(paired = hasPairSlots, a = feed(NativeMixedSide.A), b = feed(NativeMixedSide.B),
            requestedPlaying = requestedPlaying, busy = playbackBusy(), pairBusy = current?.busy != false,
            skipHold = holdingSkip, delayBuilding = current?.delayBuild?.side?.core(), canMark = canMark,
            landscape = landscape(), television = television,
            startOver = onStartOver != null && startOverTarget() != null,
            quality = selectedSides.any { qualityState(it, NativeQualityKind.VIDEO) != null })
    }
    private fun timingButtons(forA: Boolean) = ViewerTimingStep.entries.map { choice ->
        button(choice.label, "advance:${if (forA) "A" else "B"}:${choice.milliseconds}") {
            if (!hasPairSlots || panel != "Timing") return@button
            // While a delay builds, a step adds to or reduces it (#618).
            if (delayBuilding()) {
                onRelative(if (forA) choice.milliseconds else -choice.milliseconds); refresh(); return@button
            }
            if (pair()?.busy != false || playbackBusy()) return@button
            pendingMarkAlignment = null
            markAlignmentMessage = null
            onRelative(if (forA) choice.milliseconds else -choice.milliseconds); refresh()
        }.apply {
            id = View.generateViewId()
            contentDescription = say(ViewerLine.AdvanceStepDescription(if (forA) labelA else labelB, choice.milliseconds,
                if (forA) labelB else labelA))
        }
    }.also { buttons ->
        buttons.forEachIndexed { index, button ->
            if (index > 0) button.nextFocusLeftId = buttons[index - 1].id
            if (index < buttons.lastIndex) button.nextFocusRightId = buttons[index + 1].id
        }
    }
    private fun markEvent(side: NativeMixedSide) {
        if (!hasPairSlots || !isAttachedToWindow || !isShown || !overlay.isShown || panel != "Timing") return
        val current = pair() ?: return
        if (current !== observedPair || current.busy || playbackBusy()) { refresh(); return }
        val sa = runCatching { current.a.timingSnapshot() }.getOrNull()
        val sb = runCatching { current.b.timingSnapshot() }.getOrNull()
        val ta = runCatching { current.a.timelineEvidence() }.getOrNull()
        val tb = runCatching { current.b.timelineEvidence() }.getOrNull()
        if (pair() !== current || current.busy || playbackBusy()) { refresh(); return }
        if (!eventMarks.mark(side, sa, sb, ta, tb)) { refresh(); return }
        markGeneration++
        pendingMarkAlignment = null
        markAlignmentMessage = null
        if (eventMarks.complete) {
            val offset = eventMarks.offsetMs(sa, sb, ta, tb)
            val adjustment = offset?.let { runCatching { Math.negateExact(it) }.getOrNull() }
            val correspondence = eventMarks.correspondence()
            // Install before calling out: the callback may synchronously poll
            // playback or refresh this viewer. Saving uses the captured immutable
            // correspondence, independently of the local button selection.
            // The receipt and its checks are the shared core's (#1377).
            val receipt = markReceipt(current.lastTimingSettlement?.core(), adjustment)
                ?.let { MarkAlignmentReceipt(current, markGeneration, it.revision, it.deltaMs) }
            pendingMarkAlignment = receipt
            val generation = markGeneration
            val beforeAttempt = current.lastTimingAttempt
            val result = if (adjustment != null && correspondence != null && onMarkedCorrespondence != null)
                onMarkedCorrespondence.invoke(adjustment, correspondence)
                else if (adjustment != null && adjustment != 0L) onMarkedAlignment(adjustment) else null
            if (markGeneration != generation || pair() !== current || observedPair !== current) {
                refresh(); return
            }
            markAlignmentMessage = markAlignment(offset, result?.outcome?.core())
            if (receipt != null && pendingMarkAlignment === receipt) {
                when (markDispatch(receipt.deltaMs, result?.outcome?.core(), current.lastTimingAttempt !== beforeAttempt)) {
                    MarkDispatch.CLEARED -> completeMarkAlignment(receipt, MarkAlignment.NOT_NEEDED_CLEARED)
                    MarkDispatch.AWAIT -> {
                        receipt.attempt = current.lastTimingAttempt
                        receipt.accepted = true
                        reconcileMarkAlignment(current)
                    }
                    MarkDispatch.DROP -> pendingMarkAlignment = null
                }
            }
        }
        showControls(); refresh()
    }
    private fun completeMarkAlignment(receipt: MarkAlignmentReceipt, message: MarkAlignment) {
        if (pendingMarkAlignment !== receipt || markGeneration != receipt.generation ||
            pair() !== receipt.owner || observedPair !== receipt.owner || !eventMarks.complete) return
        eventMarks.clear()
        markGeneration++
        pendingMarkAlignment = null
        markAlignmentMessage = message
    }
    private fun reconcileMarkAlignment(current: NativeMixedPair?) {
        val receipt = pendingMarkAlignment ?: return
        if (!receipt.accepted) return
        val owned = current != null && current === receipt.owner && markGeneration == receipt.generation &&
            eventMarks.complete && current.lastTimingAttempt === receipt.attempt
        // A cancelled/refused transaction must not acquire a later receipt
        // from an unrelated timing action, even one with the same delta.
        when (markReceiptCheck(MarkReceipt(receipt.revision, receipt.deltaMs), owned, current?.busy == true,
            current?.lastTimingSettlement?.core())) {
            MarkReceiptCheck.APPLIED -> completeMarkAlignment(receipt, MarkAlignment.APPLIED)
            MarkReceiptCheck.DROP -> pendingMarkAlignment = null
            MarkReceiptCheck.WAIT -> Unit
        }
    }
    private fun pairOffsetAction(value: ViewerPairOffsetReadback): Boolean? = value.view().action
    private fun requestPairOffset() {
        if (panel != "Timing" || !isAttachedToWindow || !isShown || !overlay.isShown) return
        val current = pair()
        val value = pairOffsetState()
        if (current == null || current !== shownPairOffsetOwner || value == null || value != shownPairOffset ||
            current.busy || playbackBusy()) { refresh(); return }
        val enabled = pairOffsetAction(value) ?: run { refresh(); return }
        if (pair() !== current || current.busy || playbackBusy()) { refresh(); return }
        pendingMarkAlignment = null
        onPairOffsetEnabled(enabled)
        showControls(); refresh()
    }
    private fun refreshPairOffset(current: NativeMixedPair?) {
        val value = pairOffsetState()
        shownPairOffset = value
        shownPairOffsetOwner = current
        pairOffsetControls.visibility = if (value == null) GONE else VISIBLE
        if (value == null) {
            pairOffsetToggle.isEnabled = false
            pairOffsetReadback.text = ""
            return
        }
        val view = value.view()
        pairOffsetToggle.text = view.toggle
        pairOffsetToggle.isSelected = view.on
        pairOffsetToggle.isEnabled = current != null && !current.busy && !playbackBusy() && view.action != null
        ViewCompat.setStateDescription(pairOffsetToggle, view.stateDescription)
        pairOffsetToggle.contentDescription = say(ViewerLine.PairOffsetDescription(labelA, labelB, pairOffsetToggle.text.toString()))
        pairOffsetReadback.text = view.readback
        pairOffsetReadback.contentDescription = say(ViewerLine.PairOffsetReadbackDescription(labelA, labelB,
            pairOffsetReadback.text.toString()))
    }
    private fun liveMember(side: NativeMixedSide): NativePairMember? {
        if (side !in selectedSides) return null
        if (feedMessage(side) != null) return null
        val member = selectedMembers().getOrNull(side.ordinal) ?: return null
        val snapshot = runCatching { member.timingSnapshot() }.getOrNull() ?: return null
        return member.takeIf { snapshot.live }
    }
    private fun currentCatchUpPlan(side: NativeMixedSide, member: NativePairMember): NativeSeekPlan {
        val currentPair = pair()
        if (currentPair != null && (if (side == NativeMixedSide.A) currentPair.a else currentPair.b) !== member)
            return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        val snapshot = runCatching { member.timingSnapshot() }.getOrNull()
        if (snapshot == null || snapshot.state != Player.STATE_READY || adjustmentBusy())
            return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        if (snapshot.playingAd) return NativeSeekPlan(NativeSeekOutcome.AD_BLOCKED)
        return runCatching { catchUpPlan(side) }.getOrElse { NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE) }
    }
    private fun requestBackToLive(side: NativeMixedSide, shown: NativePairMember? = liveTargets[side.ordinal]) {
        val selectedPair = pair()
        if (!backToLiveEnabled[side.ordinal] || !isAttachedToWindow || visibility != VISIBLE || overlay.visibility != VISIBLE ||
            shown == null || liveTargets[side.ordinal] !== shown || liveMember(side) !== shown ||
            currentCatchUpPlan(side, shown).outcome != NativeSeekOutcome.REQUESTED ||
            pair() !== selectedPair || liveMember(side) !== shown) {
            refresh(); return
        }
        val snapshot = runCatching { shown.timingSnapshot() }.getOrNull()
        if (snapshot == null || snapshot.state != Player.STATE_READY || snapshot.playingAd) { refresh(); return }
        pendingMarkAlignment = null
        onCatchUp(side)
        showControls(); refresh()
    }
    private fun showControls() {
        overlay.visibility = VISIBLE; removeCallbacks(hideControls)
        if (panel == null && requestedPlaying) postDelayed(hideControls, 4_000)
        requestLayout()
    }
    private fun cancelRepeats() { repeats.forEach { removeCallbacks(it) }; repeats.clear() }
    private fun toggleControls() { if (overlay.isGone) showControls() else dismissControls() }
    private fun dismissControls() {
        rememberControlFocus()
        suspendControls(); panel = null; content.removeAllViews()
        panelReturnFocus = null
        qualityFields.clear()
        scroller.visibility = GONE; overlay.visibility = GONE
        if (television) requestFocus()
        requestLayout()
    }
    private fun togglePanel(value: String, opener: View? = null) {
        if (value == "Timing" && !hasPairSlots) return
        rememberControlFocus()
        invalidateFocusIntent()
        val preserveFocus = television || !isInTouchMode || overlay.hasFocus()
        focusMutationDepth++
        try {
        if (panel != value && preserveFocus) panelReturnFocus = opener ?: activeMenuAnchor ?: moreControl
        dismissMenu(false); cancelRepeats(); panel = if (panel == value) null else value
        content.removeAllViews()
        qualityFields.clear()
        // Reused controls may still belong to a removed row container.
        (listOf(volumeLabel, volume, mixLabel, balance, muteA, muteB, fit, adjustmentLabel, markResult, pairOffsetControls) + advanceA + advanceB + markButtons).forEach {
            (it.parent as? android.view.ViewGroup)?.removeView(it)
        }
        panel?.let { current ->
            content.addView(LinearLayout(context).apply {
                gravity = Gravity.CENTER_VERTICAL
                addView(nativeBackButton(context, say(ViewerLine.BackToControls)) { togglePanel(current) }.apply {
                    imageTintList = android.content.res.ColorStateList.valueOf(context.getColor(R.color.prototype_text))
                    remoteControl(this)
                }, LinearLayout.LayoutParams(dp(48), dp(48)))
                addView(text(say(ViewerLine.PanelTitle(viewerPanel(current)))).apply { gravity = Gravity.CENTER_VERTICAL },
                    LinearLayout.LayoutParams(0, -2, 1f))
                // Fit applies only to a panel that takes space from the video.
                if (panelSpace(current) == ViewerPanelSpace.RESERVE) addView(fit, LinearLayout.LayoutParams(0, -2, 1f))
            })
        }
        if (panel == "Audio") {
            content.addView(row(volumeLabel.apply { gravity = Gravity.CENTER_VERTICAL }, volume))
            if (hasPairSlots) {
                content.addView(mixLabel)
                val left = nudgeButton("◀", -1, labelA)
                val right = nudgeButton("▶", 1, labelB)
                content.addView(LinearLayout(context).apply {
                    addView(left, LinearLayout.LayoutParams(dp(48), dp(48)))
                    addView(balance, LinearLayout.LayoutParams(0, dp(48), 1f))
                    addView(right, LinearLayout.LayoutParams(dp(48), dp(48)))
                })
                content.addView(row(muteA, button(say(ViewerLine.CentreMix), "Centre mix") { changeMix(mix.copy(balance = 50)) }, muteB))
            } else selectedSides.singleOrNull()?.let { side ->
                content.addView(if (side == NativeMixedSide.A) muteA else muteB)
            }
        } else if (panel == "Timing") {
            content.addView(text(say(ViewerLine.Advance(labelA))))
            content.addView(row(*(advanceA + markButtons[0]).toTypedArray()))
            content.addView(text(say(ViewerLine.Advance(labelB))))
            content.addView(row(*(advanceB + markButtons[1]).toTypedArray()))
            content.addView(markResult)
            content.addView(adjustmentLabel)
            content.addView(pairOffsetControls)
        } else if (panel == "Status") {
            val note = text(say(ViewerLine.StatusNote))
            // Copies exactly what the panel shows. TV has no usable clipboard,
            // so it has no Copy button (#908).
            if (!television) content.addView(button(say(ViewerLine.Copy), "Copy playback status") {
                copyStatus("${details.text}\n${note.text}")
            }.apply { contentDescription = say(ViewerLine.CopyStatus) })
            content.addView(details)
            content.addView(note)
        } else if (panel == "Quality") {
            content.addView(text(say(ViewerLine.QualityNote)))
            NativeMixedSide.entries.filter { it in selectedSides }.forEach { side ->
                val label = if (side == NativeMixedSide.A) labelA else labelB
                content.addView(text(label))
                NativeQualityKind.entries.forEach { kind ->
                    val choose = button("", "quality:$side:$kind:choose") { showQualityChoices(it, side, kind) }
                    val readback = text("")
                    val capability = text("").apply { textSize = 12f }
                    val save = button(say(ViewerLine.SaveStreamDefault), "quality:$side:$kind:save") {
                        if (qualityState(side, kind)?.saving != false || playbackBusy()) return@button
                        onSaveQuality(side, kind); refresh()
                    }
                    val reset = button(say(ViewerLine.ResetStreamDefault), "quality:$side:$kind:reset") {
                        if (qualityState(side, kind)?.saving != false || playbackBusy()) return@button
                        onResetQuality(side, kind); refresh()
                    }
                    save.contentDescription = say(ViewerLine.SaveStreamDefaultDescription(label, kind.toCore()))
                    reset.contentDescription = say(ViewerLine.ResetStreamDefaultDescription(label, kind.toCore()))
                    qualityFields += QualityField(side, kind, choose, readback, capability, save, reset)
                    content.addView(choose); content.addView(readback); content.addView(capability); content.addView(row(save, reset))
                }
            }
        }
        scroller.visibility = if (panel == null) GONE else VISIBLE
        scroller.scrollTo(0, 0)
        updateLabels(); showControls(); refresh()
        if (preserveFocus) {
            if (panel == null) {
                val target = panelReturnFocus; panelReturnFocus = null
                restoreRemoteFocus(target)
            } else restoreRemoteFocus((content.getChildAt(0) as? LinearLayout)?.getChildAt(0), key = panel?.let(panelFocus::get))
        }
        } finally { focusMutationDepth-- }
    }

    private fun copyStatus(value: String) {
        try {
            checkNotNull(context.getSystemService(ClipboardManager::class.java))
                .setPrimaryClip(ClipData.newPlainText("Playback status", value))
        } catch (_: Exception) {}
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun nudgeButton(value: String, delta: Int, label: String): Button {
        val button = button(value) { changeMix(mix.nudge(delta)) }
        button.contentDescription = say(ViewerLine.Nudge(label))
        val repeat = object : Runnable {
            override fun run() {
                if (panel != "Audio" || visibility != VISIBLE || selectedMembers().all { it == null }) return
                changeMix(mix.nudge(delta)); postDelayed(this, 150)
            }
        }
        button.setOnLongClickListener {
            cancelRepeats(); repeats.add(repeat); repeat.run(); true
        }
        button.setOnTouchListener { _, event ->
            if (event.actionMasked == MotionEvent.ACTION_UP || event.actionMasked == MotionEvent.ACTION_CANCEL) cancelRepeats()
            false // Native button click/accessibility semantics remain intact.
        }
        if (television) button.setOnKeyListener { _, _, event ->
            if (event.action == KeyEvent.ACTION_UP || event.isCanceled) cancelRepeats()
            false
        }
        return button
    }

    private fun changeMix(value: TwoFeedMix) {
        mix = value; volumeApplied = false; updateLabels(); applyVolume(); showControls()
    }
    private fun applyVolume() {
        if (selectedMembers().all { it == null }) return
        // Evaluate both: a refusal must not short-circuit the second mute/gain.
        // A single feed plays at the overall volume (the shared core's mix).
        val gains = mix.gains(hasPairSlots)
        val appliedA = NativeMixedSide.A !in selectedSides || volumeRequest(NativeMixedSide.A, gains.a.toFloat())
        val appliedB = NativeMixedSide.B !in selectedSides || volumeRequest(NativeMixedSide.B, gains.b.toFloat())
        volumeApplied = appliedA && appliedB; volumeFailed = !volumeApplied
    }
    private fun updateLabels() {
        volumeLabel.text = say(ViewerLine.Overall(mix.overall.toLong()))
        mixLabel.text = say(ViewerLine.Mix(mix.balance.toLong()))
        volume.progress = mix.overall; balance.progress = mix.balance
        muteA.text = say(ViewerLine.Mute(NativeMixedSide.A.core(), mix.muteA))
        muteB.text = say(ViewerLine.Mute(NativeMixedSide.B.core(), mix.muteB))
        muteA.contentDescription = say(ViewerLine.MuteDescription(labelA, mix.muteA))
        muteB.contentDescription = say(ViewerLine.MuteDescription(labelB, mix.muteB))
        muteA.isSelected = mix.muteA; muteB.isSelected = mix.muteB
        fit.text = say(ViewerLine.FitVideo(fitVideo))
        fit.isSelected = fitVideo
    }

    private fun dismissMenu(restoreFocus: Boolean = true) {
        val previous = activeMenu
        val anchor = activeMenuAnchor
        activeMenu = null
        activeMenuAnchor = null
        previous?.setOnDismissListener(null)
        fun clear(menu: android.view.Menu) {
            for (index in 0 until menu.size()) menu.getItem(index).let { item ->
                item.setOnMenuItemClickListener(null)
                item.subMenu?.let(::clear)
            }
        }
        previous?.menu?.let(::clear)
        previous?.dismiss()
        if (previous != null && restoreFocus) restoreRemoteFocus(anchor)
    }

    private fun showMenu(anchor: View, populate: PopupMenu.() -> Unit) {
        rememberControlFocus()
        invalidateFocusIntent()
        dismissMenu(false); cancelRepeats(); removeCallbacks(hideControls)
        if (!isAttachedToWindow || visibility != VISIBLE) return
        val popup = PopupMenu(context, anchor).apply(populate)
        popup.setOnDismissListener {
            if (activeMenu === popup) {
                activeMenu = null
                activeMenuAnchor = null
                if (isAttachedToWindow && visibility == VISIBLE) {
                    showControls()
                    restoreRemoteFocus(anchor)
                }
            }
        }
        activeMenu = popup
        activeMenuAnchor = anchor
        popup.show()
    }

    private fun showMore(anchor: View) {
        val shownPair = pair()
        // The shared core decides each item (#1304); the menu shows no Mark.
        val controls = viewerControls(controlsInput(shownPair, selectedMembers(),
            transportState.skipInFlight && playbackBusy(), canMark = false))
        fun android.view.Menu.add(control: ViewerControl, onClick: () -> Unit) {
            if (control.visible) add(control.label.render()).apply {
                isEnabled = control.enabled
                setOnMenuItemClickListener { onClick(); true }
            }
        }
        showMenu(anchor) {
            menu.add(controls.startOver) { startOver() }
            menu.add(controls.playbackStatus) { togglePanel("Status") }
            menu.add(controls.quality) { togglePanel("Quality") }
            addFrameTextChoice(menu)
            menu.add(controls.layout) { onLandscape(!landscape()) }
            menu.add(controls.swap) { stage.swap() }
            if (television && hasPairSlots) {
                menu.addSubMenu(say(ViewerLine.FloatingPosition)).apply {
                    listOf(FloatingPosition(0f, 0f), FloatingPosition(1f, 0f), FloatingPosition(0f, 1f),
                        FloatingPosition(1f, 1f)).forEach { position ->
                        add(say(ViewerLine.FloatingCorner(position.x > 0f, position.y > 0f))).apply {
                            isCheckable = true; isChecked = stage.floatingPosition == position
                            setOnMenuItemClickListener { stage.placeFloating(position); true }
                        }
                    }
                }
                menu.addSubMenu(say(ViewerLine.FloatingSize)).apply {
                    FloatingFeedSize.entries.forEach { size -> add(say(ViewerLine.FloatingSizeChoice(size.core))).apply {
                        isCheckable = true; isChecked = stage.floatingSize == size
                        setOnMenuItemClickListener { stage.sizeFloating(size); true }
                    } }
                }
            }
            // Each live feed's own Back to live, which breaks a pair's offset;
            // Live in the transport keeps it (user, 2026-11-25).
            NativeMixedSide.entries.forEach { side ->
                val shown = liveTargets[side.ordinal]
                menu.add(if (side == NativeMixedSide.A) controls.backToLiveA else controls.backToLiveB) {
                    if (pair() === shownPair && shown != null) requestBackToLive(side, shown) else refresh()
                }
            }
            menu.add(setupLabel).setOnMenuItemClickListener { suspendControls(); onDiagnostics(); true }
            menu.add(controls.stop) { suspendControls(); onStop() }
        }
    }

    // Translate text in video (#664) for the main feed: the provider default,
    // overridden for this stream only. Unreadable frames are reported, not worked around.
    private fun frameTextMain(): NativeMixedSide? = frameTextMainFeed(selectedSides, stage.primarySide)
    private fun frameTextPlayer(side: NativeMixedSide) = if (side == NativeMixedSide.A) a else b
    private fun frameTextReadable(side: NativeMixedSide, feed: FrameTextFeed) =
        feed.framesReadable && frameTextPlayer(side).videoSurfaceView is android.view.TextureView

    private fun addFrameTextChoice(menu: android.view.Menu) {
        val feeds = frameText ?: return
        val side = frameTextMain() ?: return
        val feed = feeds(side) ?: return
        val readable = frameTextReadable(side, feed)
        menu.add(frameTextNoticeText(if (readable) FrameTextNotice.CHOICE else FrameTextNotice.CHOICE_UNAVAILABLE).render()).apply {
            isCheckable = true
            isChecked = readable && frameTextEnabled(feed, frameTextOverrides[side])
            isEnabled = readable
            setOnMenuItemClickListener {
                val on = frameTextOverrides.toggle(side, feed)
                refresh()
                showNotice(frameTextNoticeText(if (on) FrameTextNotice.TURNED_ON else FrameTextNotice.TURNED_OFF).render())
                true
            }
        }
    }

    private fun updateFrameText() {
        val feeds = frameText ?: return
        val side = frameTextMain()
        val feed = side?.let(feeds)
        val run = if (side == null || !isAttachedToWindow) FrameTextRun.OFF
            else frameTextRun(feed, frameTextOverrides[side], mainPane = true,
                surfaceReadable = frameTextPlayer(side).videoSurfaceView is android.view.TextureView)
        if (run == FrameTextRun.RUNNING && side != null && feed != null) {
            (frameTextRunner ?: FrameTextRunner(context).also { frameTextRunner = it })
                .attach(side, frameTextPlayer(side), stage.textLayer(side), feed.source)
        } else frameTextRunner?.detach()
        if (run == FrameTextRun.UNAVAILABLE && side != null && frameTextUnavailableShown.add(side))
            showNotice(frameTextNoticeText(FrameTextNotice.UNAVAILABLE).render())
    }

    private fun closeFrameText() {
        frameTextRunner?.close(); frameTextRunner = null
        frameTextOverrides.clear(); frameTextUnavailableShown.clear()
    }

    private fun showQualityChoices(anchor: View, side: NativeMixedSide, kind: NativeQualityKind) {
        val state = qualityState(side, kind) ?: return
        if (state.saving || playbackBusy()) return
        if (side !in selectedSides) return
        val control = selectedMembers().getOrNull(side.ordinal)?.qualitySnapshot()?.controls?.get(kind)
        showMenu(anchor) {
            fun choice(title: String, request: NativeQualityRequest?, checked: Boolean) {
                menu.add(title).apply {
                    isCheckable = true; isChecked = checked
                    setOnMenuItemClickListener {
                        if (qualityState(side, kind)?.saving == false && !playbackBusy()) {
                            onQualityOverride(side, kind, request); refresh()
                        }
                        true
                    }
                }
            }
            // The shared core lists and words the choices (#991).
            val choices = qualityChoices(state.core(kind), control?.toCore(kind))
            choices.zip(qualityChoicesText(choices)).forEach { (entry, title) ->
                choice(title.render(), when (val value = entry.choice) {
                    is QualityChoiceKind.StreamDefault -> null
                    is QualityChoiceKind.Auto -> NativeQualityRequest.auto
                    is QualityChoiceKind.Track -> NativeQualityRequest(value.track.toNative())
                }, entry.checked)
            }
        }
    }

    fun refresh() {
        val focused = findFocus()
        val key = focused?.let(controlKeys::get)
        val generation = focusGeneration
        val scope = panel
        if (pendingFocus == null) rememberControlFocus()
        focusMutationDepth++
        try { refreshControls() } finally { focusMutationDepth-- }
        // A focused step that just became busy is protected like a disabled one
        // (#617): if anything moves focus away, the next Select restores it.
        val busyStep = focused != null && (focused in advanceA && shownControls?.advanceA?.dimmed == true ||
            focused in advanceB && shownControls?.advanceB?.dimmed == true)
        if (generation == focusGeneration && scope == panel && key != null && focused?.isShown == true &&
            (!focused.isEnabled || busyStep) && pendingFocus == null) {
            pendingFocus = FocusIntent(key, scope, generation)
        }
        pendingFocus?.let { intent ->
            if (intent.generation != focusGeneration || intent.panel != panel) pendingFocus = null
            else if (findControl(intent.key)?.let { it.isEnabled && !it.isFocused } == true)
                restoreRemoteFocus(key = intent.key, pending = intent)
        }
    }
    private fun refreshControls() {
        val current = pair()
        if (observedPair !== current) {
            invalidateFocusIntent(); panelFocus.clear(); overlayFocus = null
            observedPair = current; volumeApplied = false
            eventMarks.clear()
            markGeneration++
            pendingMarkAlignment = null
            markAlignmentMessage = null
        }
        reconcileMarkAlignment(current)
        if (stage.bindPlayers()) volumeApplied = false
        stage.updateMessages()
        updateFrameText()
        val available = selectedMembers()
        NativeMixedSide.entries.forEach { side ->
            val index = side.ordinal
            val member = liveMember(side)
            liveTargets[index] = member
            backToLiveEnabled[index] = member != null &&
                currentCatchUpPlan(side, member).outcome == NativeSeekOutcome.REQUESTED && liveMember(side) === member
        }
        if (available.any { it != null } && !volumeApplied) applyVolume()
        val wasPlaying = requestedPlaying
        // A pair skip holds both feeds briefly; keep the requested state shown
        // so the overlay neither flickers nor appears for a hidden skip.
        val holdingSkip = transportState.skipInFlight && playbackBusy()
        if (!holdingSkip) requestedPlaying = available.any { it?.timingSnapshot()?.playWhenReady == true }
        refreshTransport(moveSettling())
        // The shared core's rule (UX-027): Timing, Mark and the requested
        // adjustment belong to a pair whose feeds are both attached, which
        // its pair controller holds.
        val timingReady = current != null && viewerTransportOffer(viewerTransportMode(hasPairSlots,
            available.getOrNull(0) != null, available.getOrNull(1) != null)).timing
        val sa = runCatching { current?.a?.timingSnapshot() }.getOrNull()
        val sb = runCatching { current?.b?.timingSnapshot() }.getOrNull()
        val ta = runCatching { current?.a?.timelineEvidence() }.getOrNull()
        val tb = runCatching { current?.b?.timelineEvidence() }.getOrNull()
        val markedOffset = eventMarks.offsetMs(sa, sb, ta, tb)
        // The shared core decides what each control shows (#1304).
        val controls = viewerControls(controlsInput(current, available, holdingSkip, eventMarks.canMark(sa, sb, ta, tb)))
        shownControls = controls
        refreshControl(play, controls.play)
        // A busy timing step stays enabled and keeps focus (#617). Disabling the
        // focused step let Android move focus to another control, where a quick
        // next Select acted on it (for example Back to sources). The step's
        // handler ignores presses until the adjustment completes.
        advanceA.forEach { control -> refreshTimingStep(control, controls.advanceA) }
        advanceB.forEach { control -> refreshTimingStep(control, controls.advanceB) }
        markButtons.forEachIndexed { index, control ->
            refreshControl(control, if (index == 0) controls.markA else controls.markB)
            control.isSelected = if (index == 0) eventMarks.markedA else eventMarks.markedB
        }
        markResult.text = eventMarkNoticeText(eventMarkNotice(eventMarks.markedA, eventMarks.markedB, playbackBusy(),
            markedOffset, markAlignmentMessage)).render()
        markResult.contentDescription = say(ViewerLine.EventMarksDescription(labelA, labelB, markResult.text.toString()))
        val requested = pairAdjustment(timingReady, current?.requestedAdjustmentValid == true,
            current?.requestedAdjustmentMs ?: 0L)
        val adjustment = pairAdjustmentText(requested).render()
        val status = statusOverride() ?: current?.statusMessage ?: ViewerStatus.NoPlayback
        // Full status is in the Status panel; its changes show as brief notices.
        notices.observe(viewerStatusLineText(status, volumeFailed).render(), selectedSides.associate { side ->
            side.name to (feedMessage(side) == null)
        }, SystemClock.elapsedRealtime())?.let(::showNotice)
        val quality = NativeMixedSide.entries.mapNotNull { side ->
            available.getOrNull(side.ordinal)?.qualitySnapshot()?.let { ViewerFeedText(side.core(), it.details()) }
        }
        val routes = NativeMixedSide.entries.filter { it in selectedSides }.mapNotNull { side ->
            routeStatus(side)?.let { ViewerFeedText(side.core(), it) }
        }
        details.text = viewerStatusDetailsText(ViewerStatusDetails(volumeFailed, status, requested, routes, quality)).render()
        details.contentDescription = say(ViewerLine.StatusDescription(details.text.toString()))
        adjustmentLabel.text = adjustment
        adjustmentLabel.contentDescription = say(ViewerLine.AdjustmentDescription(labelA, labelB, adjustment))
        refreshPairOffset(current)
        qualityFields.forEach { field ->
            val state = qualityState(field.side, field.kind)
            val snapshot = available.getOrNull(field.side.ordinal)?.qualitySnapshot()
            val control = snapshot?.controls?.get(field.kind)
            val label = label(field.side)
            val actual = if (field.kind == NativeQualityKind.VIDEO) snapshot?.video else snapshot?.audio
            // The shared core composes and words the field (#991).
            val readback = state?.core(field.kind)
            val view = qualityField(QualityFieldInput(field.kind.toCore(), readback, actual?.toCore(),
                control?.toCore(field.kind), state?.message, state?.saving != false || playbackBusy()))
            field.choose.text = qualityFieldChooseText(view).render()
            field.choose.contentDescription = say(ViewerLine.QualityChooseDescription(label, field.kind.toCore(),
                readback?.scope, state?.effective?.toCore()))
            field.readback.text = qualityFieldReadbackText(view).render()
            field.capability.text = qualityFieldCapabilityText(view).render()
            field.choose.isEnabled = view.enabled; field.save.isEnabled = view.enabled; field.reset.isEnabled = view.enabled
        }
        if (wasPlaying != requestedPlaying) showControls()
        // The viewer opens before its feeds are ready, while Play/Pause is
        // still disabled and focus had to fall back. Until the person moves
        // focus, put it on Play/Pause as soon as that can take it (#656).
        if (startFocusPending && play.isEnabled && play.isShown && !play.isFocused && panel == null &&
            activeMenu == null && pendingFocus == null) {
            startFocusPending = false
            restoreRemoteFocus(play)
        } else if (play.isFocused) startFocusPending = false
        if (available.all { it == null }) suspendControls()
    }
    private fun refreshTransport(holdingSkip: Boolean) {
        val target = transportTarget()
        val previous = transport
        transport = target
        positionRow.visibility = if (target == null) GONE else VISIBLE
        skipButtons.forEach { it.visibility = if (target == null) GONE else VISIBLE }
        // Live shows on live views; it stays focusable once at live, only
        // dimmed, so focus never jumps to another control (#617).
        val liveView = target?.anyLive == true || target == null && !hasPairSlots && liveTargets.any { it != null }
        liveButton.visibility = if (liveView) VISIBLE else GONE
        liveAtEdge = liveView && atLiveEdge(target)
        liveButton.alpha = if (liveAtEdge) 0.5f else 1f
        ViewCompat.setStateDescription(liveButton, if (liveAtEdge) say(ViewerLine.AtLive) else null)
        if (target == null) {
            if (scrubbingMs != null) cancelScrub()
        } else {
            val label = if (target.side == NativeMixedSide.A) labelA else labelB
            positionTitle.text = label
            if (!scrubTouch) scrubbingMs = scrubbingMs?.let { rebaseScrub(it, previous, target) }
            val shown = viewerTransportShownMs(transportState, holdingSkip, scrubbingMs, target.positionMs)
            positionTime.text = scrubbingMs?.let { scrubTarget(it, target) }
                ?: formatTransportPosition(shown, target.durationMs, target.live)
            positionTime.contentDescription = describeTransportPosition(shown, target.durationMs, target.live)
            scrub.max = (target.durationMs / 1_000).toInt().coerceAtLeast(1)
            if (scrubbingMs == null || !scrubTouch) scrub.progress = (shown / 1_000).toInt()
            scrub.contentDescription = say(ViewerLine.PositionIn(positionTitle.text.toString()))
            ViewCompat.setStateDescription(scrub, describeTransportPosition(shown, target.durationMs, target.live))
        }
        // Live pressed while the last skip settled runs next; later presses
        // stay queued behind it. Further skips run as one skip.
        when (val action = transportNext(ViewerTransportEvent.Observed(holdingSkip))) {
            ViewerTransportAction.RunQueuedLive -> post {
                val next = transportTarget()
                if (next != null && next.anyLive && !playbackBusy() && isAttachedToWindow && visibility == VISIBLE)
                    dispatchLive(next)
            }
            is ViewerTransportAction.RunQueuedSkip -> post {
                val next = transportTarget()
                if (next != null && !playbackBusy() && isAttachedToWindow && visibility == VISIBLE)
                    dispatchSkip(action.deltaMs, false, next)
            }
            else -> {}
        }
    }

    // System Back unwinds menus, panels and the toolbar before stopping playback.
    // Popup windows normally consume Back themselves; also handle dispatcher
    // delivery here without invoking any menu action or playback command.
    fun handleBack(): Boolean {
        if (!isAttachedToWindow || visibility != VISIBLE) return false
        if (activeMenu != null) {
            dismissMenu(); showControls()
            return true
        }
        // Back abandons an uncommitted scrub without moving the feeds.
        if (scrubbingMs != null) { cancelScrub(); showControls(); refresh(); return true }
        panel?.let { togglePanel(it); return true }
        if (!overlay.isGone) {
            dismissControls()
            return true
        }
        return false
    }
    fun open() { visibility = VISIBLE; startFocusPending = panel == null && overlayFocus == null; showControls(); refresh(); restoreRemoteFocus(key = panel?.let(panelFocus::get) ?: overlayFocus) }
    fun endSession() { suspendControls(); closeFrameText(); scrubPreviews?.clear(); clearNotice(); notices.reset(); panelFocus.clear(); overlayFocus = null; suppressedFocusPress = null; stage.unbindPlayers(); observedPair = null; eventMarks.clear(); markGeneration++; pendingMarkAlignment = null; markAlignmentMessage = null; visibility = GONE }
    fun suspendControls() {
        invalidateFocusIntent()
        dismissMenu(false); cancelRepeats(); revealPress = null; removeCallbacks(hideControls)
        cancelScrub(); removeCallbacks(deferredToggle); tapGesture.reset(); transportNext(ViewerTransportEvent.Reset)
    }
    override fun onDetachedFromWindow() {
        // Detaching stops sampling and clears frames; the in-stream choice stays until endSession.
        frameTextRunner?.close(); frameTextRunner = null
        suspendControls(); clearNotice(); stage.unbindPlayers(); super.onDetachedFromWindow()
    }
    // A brief notice from the owner, such as where remembered positions resumed.
    fun announce(message: String) {
        if (isAttachedToWindow && visibility == VISIBLE) showNotice(notices.hold(message, SystemClock.elapsedRealtime()))
    }
    private fun showNotice(message: String) {
        if (panel == "Status") return // The open panel already shows it.
        removeCallbacks(fadeNotice); statusNotice.animate().cancel()
        statusNotice.text = message; statusNotice.alpha = 1f; statusNotice.visibility = VISIBLE
        postDelayed(fadeNotice, ViewerStatusNotices.SHOWN_MS)
    }
    private fun clearNotice() {
        removeCallbacks(fadeNotice); statusNotice.animate().cancel(); statusNotice.visibility = GONE
    }

    override fun onMeasure(widthSpec: Int, heightSpec: Int) {
        val w = MeasureSpec.getSize(widthSpec); val h = MeasureSpec.getSize(heightSpec)
        val contentW = (w - paddingLeft - paddingRight).coerceAtLeast(0)
        val contentH = (h - paddingTop - paddingBottom).coerceAtLeast(0)
        val density = resources.displayMetrics.density
        val open = panel != null
        val side = viewerSideSheet(contentW, landscape(), open, density)
        val sheetW = viewerSheetWidth(contentW, landscape(), open, density, scroller.paddingLeft + scroller.paddingRight)
        val barWidth = MeasureSpec.makeMeasureSpec(contentW, MeasureSpec.EXACTLY)
        val atMost = MeasureSpec.makeMeasureSpec(contentH, MeasureSpec.AT_MOST)
        topBar.measure(barWidth, atMost); bottomBar.measure(barWidth, atMost)
        scroller.maximumHeight = viewerSheetCap(contentH, topBar.measuredHeight, bottomBar.measuredHeight)
        if (scroller.visibility != GONE) scroller.measure(MeasureSpec.makeMeasureSpec(sheetW, MeasureSpec.EXACTLY), atMost)
        val visible = !overlay.isGone
        val next = viewerOverlayPlan(contentW, contentH, landscape(), visible, panelSpace(panel), fitVideo,
            topBar.measuredHeight, bottomBar.measuredHeight, sheetW,
            if (scroller.visibility != GONE) scroller.measuredHeight else 0, side)
        plan = next
        next.sheet?.let { sheet ->
            scroller.measure(MeasureSpec.makeMeasureSpec(sheet.width, MeasureSpec.EXACTLY),
                MeasureSpec.makeMeasureSpec(sheet.height, MeasureSpec.EXACTLY))
        }
        overlay.measure(barWidth, MeasureSpec.makeMeasureSpec(contentH, MeasureSpec.EXACTLY))
        stage.floatingTop = next.floatingTop
        stage.floatingRight = next.floatingRight
        stage.floatingBottom = next.floatingBottom
        stage.measure(MeasureSpec.makeMeasureSpec(next.stage.width, MeasureSpec.EXACTLY),
            MeasureSpec.makeMeasureSpec(next.stage.height, MeasureSpec.EXACTLY))
        statusNotice.measure(MeasureSpec.makeMeasureSpec(minOf(dp(480), (next.stage.width - dp(32)).coerceAtLeast(0)),
            MeasureSpec.AT_MOST), atMost)
        if (scrubPreview.visibility != GONE) {
            // 16:9, 192 dp wide, or a third of the width on a narrow view.
            val previewW = minOf(dp(192), contentW / 3) + scrubPreview.paddingLeft + scrubPreview.paddingRight
            val previewH = (previewW - scrubPreview.paddingLeft - scrubPreview.paddingRight) * 9 / 16 +
                scrubPreview.paddingTop + scrubPreview.paddingBottom
            scrubPreview.measure(MeasureSpec.makeMeasureSpec(previewW, MeasureSpec.EXACTLY),
                MeasureSpec.makeMeasureSpec(previewH, MeasureSpec.EXACTLY))
        }
        setMeasuredDimension(w, h)
    }
    override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
        stage.layout(paddingLeft, paddingTop, paddingLeft + stage.measuredWidth, paddingTop + stage.measuredHeight)
        if (overlay.visibility != GONE) overlay.layout(paddingLeft, paddingTop,
            paddingLeft + overlay.measuredWidth, paddingTop + overlay.measuredHeight)
        if (statusNotice.visibility != GONE) {
            // Centered over the video, below where the top bar appears.
            val x = paddingLeft + (stage.measuredWidth - statusNotice.measuredWidth) / 2
            val y = paddingTop + topBar.measuredHeight + dp(8)
            statusNotice.layout(x, y, x + statusNotice.measuredWidth, y + statusNotice.measuredHeight)
        }
    }
    private fun landscape() = television || resources.configuration.orientation == Configuration.ORIENTATION_LANDSCAPE

    // Children are measured by the viewer and placed at its overlay plan.
    private inner class ControlsLayer : FrameLayout(context) {
        override fun onMeasure(widthSpec: Int, heightSpec: Int) {
            setMeasuredDimension(MeasureSpec.getSize(widthSpec), MeasureSpec.getSize(heightSpec))
        }
        override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
            val current = plan ?: return
            fun place(view: View, rect: ViewerRect?) {
                if (view.visibility == GONE || rect == null) return
                view.layout(rect.left, rect.top, rect.left + rect.width, rect.top + rect.height)
            }
            place(topBar, current.topBar); place(bottomBar, current.bottomBar); place(scroller, current.sheet)
            placePreview(current.bottomBar)
        }
        // Above the scrub bar, centred on the pending position within the bar.
        private fun placePreview(bar: ViewerRect?) {
            if (scrubPreview.visibility == GONE || bar == null || positionRow.visibility == GONE) return
            val track = (scrub.width - scrub.paddingLeft - scrub.paddingRight).coerceAtLeast(0)
            val fraction = if (scrub.max > 0) scrub.progress.toFloat() / scrub.max else 0f
            val thumb = bar.left + positionRow.left + scrub.left + scrub.paddingLeft + (track * fraction).toInt()
            val w = scrubPreview.measuredWidth; val h = scrubPreview.measuredHeight
            val minX = bar.left + dp(8)
            val x = (thumb - w / 2).coerceIn(minX, (bar.left + bar.width - dp(8) - w).coerceAtLeast(minX))
            val y = (bar.top + positionRow.top - h - dp(4)).coerceAtLeast(0)
            scrubPreview.layout(x, y, x + w, y + h)
        }
    }

    // With skips shown, the five transport controls share up to 560 dp equally,
    // or the six with Live up to 672 dp; otherwise Play/Pause and Live keep their widths.
    private inner class TransportRow : LinearLayout(context) {
        override fun onMeasure(widthSpec: Int, heightSpec: Int) {
            val available = MeasureSpec.getSize(widthSpec)
            val live = liveButton.visibility != GONE
            // Six controls keep 48 dp targets on a 320 dp phone with 3 dp gaps.
            val gap = dp(if (live) 3 else 4)
            for (index in 1 until childCount) (getChildAt(index).layoutParams as LayoutParams).let {
                if (it.marginStart != gap) it.marginStart = gap
            }
            val width = if (skipButtons.any { it.visibility != GONE }) minOf(available, dp(if (live) 672 else 560)) else {
                var natural = 0
                for (control in listOf(play, liveButton).filter { it.visibility != GONE }) {
                    control.measure(MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED), heightSpec)
                    natural += control.measuredWidth
                }
                // Play/Pause alone keeps its existing width; Live adds itself and its gap.
                minOf(available, natural + if (live) gap * 2 else 0)
            }
            super.onMeasure(MeasureSpec.makeMeasureSpec(width, MeasureSpec.EXACTLY), heightSpec)
        }
    }

    private inner class CappedScrollView : ScrollView(context) {
        var maximumHeight = 0
            set(value) { if (field != value) { field = value; requestLayout() } }
        override fun onMeasure(widthSpec: Int, heightSpec: Int) {
            super.onMeasure(widthSpec, MeasureSpec.makeMeasureSpec(minOf(maximumHeight, MeasureSpec.getSize(heightSpec)), MeasureSpec.AT_MOST))
        }
    }

    private inner class FeedStage : FrameLayout(context) {
        var floatingTop = 0
            set(value) { if (field != value) { field = value; requestLayout() } }
        var floatingBottom = 0
            set(value) { if (field != value) { field = value; requestLayout() } }
        var floatingRight = 0
            set(value) { if (field != value) { field = value; requestLayout() } }
        private var primaryA = true
        val primarySide get() = if (primaryA) NativeMixedSide.A else NativeMixedSide.B
        private var floating = FloatingPosition()
        val floatingPosition get() = floating
        var floatingSize = FloatingFeedSize.MEDIUM
            private set
        fun placeFloating(position: FloatingPosition) { floating = position; showControls(); requestLayout() }
        fun sizeFloating(size: FloatingFeedSize) { floatingSize = size; showControls(); requestLayout() }
        private var ratioA = 16f / 9f
        private var ratioB = 16f / 9f
        private var playerA: Player? = null
        private var playerB: Player? = null
        private val listenerA = object : Player.Listener { override fun onVideoSizeChanged(size: VideoSize) { ratioA = aspect(size); requestLayout() } }
        private val listenerB = object : Player.Listener { override fun onVideoSizeChanged(size: VideoSize) { ratioB = aspect(size); requestLayout() } }
        private fun aspect(size: VideoSize) = if (size.width > 0 && size.height > 0) size.width * size.pixelWidthHeightRatio / size.height else 16f / 9f
        private val paneA = pane(a, labelA, true)
        private val paneB = pane(b, labelB, false)
        private val noticeA = notice(paneA, NativeMixedSide.A)
        private val noticeB = notice(paneB, NativeMixedSide.B)
        // Translated text in video (#664) sits over the video, below the pane's notice.
        private val textA = FrameTextLayer(context, a).also { paneA.addView(it, 1, LayoutParams(-1, -1)) }
        private val textB = FrameTextLayer(context, b).also { paneB.addView(it, 1, LayoutParams(-1, -1)) }
        fun textLayer(side: NativeMixedSide) = if (side == NativeMixedSide.A) textA else textB
        // "Building delay… 0:40" over the held feed's frozen frame (#618),
        // the same on phone and TV. The frame stays visible around it.
        private val buildingA = building(paneA)
        private val buildingB = building(paneB)
        private fun building(pane: FrameLayout) = text("").apply {
            visibility = GONE; gravity = Gravity.CENTER
            setPadding(dp(12), dp(8), dp(12), dp(8))
            background = context.prototypeSurface(R.color.prototype_panel)
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_YES
            pane.addView(this, LayoutParams(-2, -2, Gravity.CENTER))
        }
        private inner class FeedNotice(val scroll: ScrollView, val message: TextView, val recovery: Button)
        init {
            setOnClickListener { videoTap() }
            if (television) isFocusable = false
            if (NativeMixedSide.A in selectedSides) addView(paneA)
            if (NativeMixedSide.B in selectedSides) addView(paneB)
        }
        fun bindPlayers(): Boolean {
            val nextA = a.player.takeIf { NativeMixedSide.A in selectedSides }
            val nextB = b.player.takeIf { NativeMixedSide.B in selectedSides }
            if (playerA === nextA && playerB === nextB) return false
            unbindPlayers(); playerA = nextA; playerB = nextB
            playerA?.addListener(listenerA); playerB?.addListener(listenerB)
            ratioA = playerA?.videoSize?.let(::aspect) ?: ratioA
            ratioB = playerB?.videoSize?.let(::aspect) ?: ratioB
            requestLayout()
            return true
        }
        private fun notice(pane: FrameLayout, side: NativeMixedSide): FeedNotice {
            val notice = text("")
            val recover = button("", "recovery:$side") { control ->
                if (side in selectedSides && control.isEnabled && feedMessage(side) != null && feedRecovery(side)?.enabled == true) {
                    control.isEnabled = false
                    onRecoverFeed(side)
                    refresh()
                }
            }
            val body = LinearLayout(context).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(dp(12), dp(36), dp(12), dp(8))
                addView(notice, LinearLayout.LayoutParams(-1, -2))
                addView(recover, LinearLayout.LayoutParams(-2, -2))
            }
            val scroll = object : ScrollView(context) {
                private val slop = ViewConfiguration.get(context).scaledTouchSlop
                private var downX = 0f
                private var downY = 0f
                private var tap = false
                private var recoveryGesture = false
                override fun dispatchTouchEvent(event: MotionEvent): Boolean {
                    when (event.actionMasked) {
                        MotionEvent.ACTION_DOWN -> {
                            downX = event.x; downY = event.y; tap = true
                            val bounds = Rect()
                            recover.getDrawingRect(bounds)
                            offsetDescendantRectToMyCoords(recover, bounds)
                            // Reserve disabled actions too: tapping Retry during cleanup
                            // must not unexpectedly swap the floating feed.
                            recoveryGesture = recover.visibility == VISIBLE && bounds.contains(event.x.toInt(), event.y.toInt())
                        }
                        MotionEvent.ACTION_MOVE -> if (abs(event.x - downX) > slop || abs(event.y - downY) > slop) tap = false
                        MotionEvent.ACTION_POINTER_DOWN, MotionEvent.ACTION_CANCEL -> tap = false
                        MotionEvent.ACTION_UP -> if (!recoveryGesture && tap && abs(event.x - downX) <= slop && abs(event.y - downY) <= slop) {
                            tap = false
                            // Finish native touch handling before forwarding one pane click.
                            // Scrolling keeps its normal event stream and never swaps feeds.
                            val cancel = MotionEvent.obtain(event).apply { action = MotionEvent.ACTION_CANCEL }
                            try { super.dispatchTouchEvent(cancel) } finally { cancel.recycle() }
                            performClick()
                            return true
                        }
                    }
                    return super.dispatchTouchEvent(event)
                }
            }.apply {
                setOnClickListener { pane.performClick() }
                setBackgroundColor(context.getColor(R.color.prototype_background))
                addView(body, LayoutParams(-1, -2))
                visibility = GONE
            }
            // Preparation and recovery notices sit above the video surface.
            pane.addView(scroll, 1, LayoutParams(-1, -1))
            return FeedNotice(scroll, notice, recover)
        }
        fun updateMessages() {
            fun update(side: NativeMixedSide, player: PlayerView, label: String, notice: FeedNotice) {
                if (side !in selectedSides) {
                    player.visibility = GONE
                    notice.scroll.visibility = GONE
                    notice.recovery.isEnabled = false
                    return
                }
                val message = feedMessage(side)
                val recovery = if (message == null) null else feedRecovery(side)
                notice.message.text = message.orEmpty()
                notice.scroll.visibility = if (message == null) GONE else VISIBLE
                player.visibility = if (message == null) VISIBLE else GONE
                notice.message.contentDescription = say(ViewerLine.FeedLine(label, message.orEmpty()))
                notice.recovery.text = recovery?.label.orEmpty()
                notice.recovery.contentDescription = say(ViewerLine.FeedAction(label, recovery?.label.orEmpty()))
                notice.recovery.visibility = if (recovery == null) GONE else VISIBLE
                notice.recovery.isEnabled = recovery?.enabled == true
            }
            update(NativeMixedSide.A, a, labelA, noticeA)
            update(NativeMixedSide.B, b, labelB, noticeB)
            val build = pair()?.delayBuild
            fun caption(side: NativeMixedSide, view: TextView, label: String) {
                val shown = build?.side == side && side in selectedSides && feedMessage(side) == null
                view.visibility = if (shown) VISIBLE else GONE
                if (!shown) return
                view.text = delayBuildLabel(checkNotNull(build).remainingMs)
                view.contentDescription = say(ViewerLine.FeedLine(label, view.text.toString()))
            }
            caption(NativeMixedSide.A, buildingA, labelA)
            caption(NativeMixedSide.B, buildingB, labelB)
        }
        fun unbindPlayers() { playerA?.removeListener(listenerA); playerB?.removeListener(listenerB); playerA = null; playerB = null }
        fun swap() { if (hasPairSlots) { primaryA = !primaryA; cancelScrub(); showControls(); requestLayout(); refresh() } }
        @SuppressLint("ClickableViewAccessibility")
        private fun pane(player: PlayerView, label: String, sideA: Boolean) = FrameLayout(context).apply {
            setBackgroundColor(Color.BLACK)
            addView(player, LayoutParams(-1, -1))
            // Parent handles viewing gestures, never the PlayerView's own transport.
            player.isClickable = false; player.isFocusable = false
            contentDescription = say(ViewerLine.FeedDescription(label, hasPairSlots))
            // The floating feed's tap swaps at once; it has no double tap.
            setOnClickListener { if (hasPairSlots && landscape() && sideA != primaryA) swap() else videoTap() }
            var downX = 0f; var downY = 0f; var originLeft = 0; var originTop = 0; var dragged = false
            var gestureActive = false; var gestureDownTime = 0L
            val slop = ViewConfiguration.get(context).scaledTouchSlop
            setOnTouchListener { view, event ->
                when (event.actionMasked) {
                    MotionEvent.ACTION_DOWN -> {
                        gestureActive = true; gestureDownTime = event.downTime
                        downX = event.rawX; downY = event.rawY; originLeft = view.left; originTop = view.top; dragged = false
                        true
                    }
                    MotionEvent.ACTION_MOVE -> {
                        if (hasPairSlots && gestureActive && event.downTime == gestureDownTime && landscape() && sideA != primaryA) {
                            val dx = event.rawX - downX; val dy = event.rawY - downY
                            if (abs(dx) > slop || abs(dy) > slop) dragged = true
                            if (dragged) {
                                floating = FloatingPosition.fromPixels(originLeft + dx, originTop + dy - floatingTop,
                                    floatingRight - view.width, floatingBottom - floatingTop - view.height)
                                requestLayout()
                            }
                        }
                        true
                    }
                    MotionEvent.ACTION_UP -> {
                        val click = gestureActive && event.downTime == gestureDownTime && !dragged
                        gestureActive = false
                        if (click) view.performClick()
                        true
                    }
                    MotionEvent.ACTION_CANCEL -> { gestureActive = false; dragged = false; true }
                    else -> true
                }
            }
            if (television) isFocusable = false
        }
        // Notice content avoids the visible bars and panels without moving the video.
        // Translated text in video (#664) keeps to the same unobscured range.
        private fun insetNotice(notice: FeedNotice, rect: ViewerRect) {
            val insets = viewerPaneInsets(rect, floatingTop, floatingRight, floatingBottom)
            notice.scroll.setPadding(0, insets.top, insets.right, insets.bottom)
            (if (notice === noticeA) textA else textB).insets = insets
        }
        override fun onMeasure(widthSpec: Int, heightSpec: Int) {
            setMeasuredDimension(MeasureSpec.getSize(widthSpec), MeasureSpec.getSize(heightSpec))
            if (!hasPairSlots) {
                val full = ViewerRect(0, 0, measuredWidth, measuredHeight)
                insetNotice(noticeA, full); insetNotice(noticeB, full)
                for (index in 0 until childCount) getChildAt(index).measure(
                    MeasureSpec.makeMeasureSpec(measuredWidth, MeasureSpec.EXACTLY),
                    MeasureSpec.makeMeasureSpec(measuredHeight, MeasureSpec.EXACTLY))
                return
            }
            val bounds = twoFeedBounds(measuredWidth, measuredHeight, landscape(), primaryA, ratioA, ratioB, floating,
                floatingBottom, floatingRight, floatingSize, floatingTop)
            fun measure(view: View, rect: ViewerRect) { view.measure(MeasureSpec.makeMeasureSpec(rect.width, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(rect.height, MeasureSpec.EXACTLY)) }
            insetNotice(noticeA, bounds.a); insetNotice(noticeB, bounds.b)
            measure(paneA, bounds.a); measure(paneB, bounds.b)
        }
        override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
            if (!hasPairSlots) {
                for (index in 0 until childCount) getChildAt(index).layout(0, 0, width, height)
                return
            }
            val bounds = twoFeedBounds(width, height, landscape(), primaryA, ratioA, ratioB, floating,
                floatingBottom, floatingRight, floatingSize, floatingTop)
            fun place(view: View, rect: ViewerRect) {
                view.measure(MeasureSpec.makeMeasureSpec(rect.width, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(rect.height, MeasureSpec.EXACTLY))
                view.layout(rect.left, rect.top, rect.left + rect.width, rect.top + rect.height)
            }
            place(paneA, bounds.a); place(paneB, bounds.b)
            if (landscape()) (if (primaryA) paneB else paneA).bringToFront()
        }
    }
}

private const val STOP_KEY = "Stop"
private const val OVERLAY_SCRIM = 0x99000000.toInt() // Black at 60%.
private const val OVERLAY_TEXT = 0xFFE8ECEE.toInt()

// A skip's settling (a pair hold, or a feed buffering at its new position)
// stops queuing further presses after this long, like the pair hold.
private val SKIP_SETTLE_LIMIT_MS: Long = net.fstab.tachiai.core.timingConstants().settleLimitMs
