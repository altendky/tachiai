package net.fstab.tachiai.presentation

import kotlin.reflect.KType
import kotlin.reflect.full.createType
import net.fstab.tachiai.core.ConformanceVectors
import net.fstab.tachiai.core.CountdownClock
import net.fstab.tachiai.core.EventMarkNotice
import net.fstab.tachiai.core.LiveNotice
import net.fstab.tachiai.core.OldestResumeNotice
import net.fstab.tachiai.core.PairOffsetSessionView
import net.fstab.tachiai.core.PlaybackClock
import net.fstab.tachiai.core.ReplayResumeNotice
import net.fstab.tachiai.core.SkipAmount
import net.fstab.tachiai.core.SkipRefusal
import net.fstab.tachiai.core.StartOverNotice
import net.fstab.tachiai.core.TransportPosition
import net.fstab.tachiai.core.timingConstants
import net.fstab.tachiai.platform.media.DELAY_BUILD_HOLD_MARGIN_MS
import net.fstab.tachiai.platform.media.DELAY_BUILD_REANCHOR_LIMIT
import net.fstab.tachiai.platform.media.DELAY_BUILD_RESUME_LIMIT_MS
import net.fstab.tachiai.platform.media.DELAY_BUILD_SLACK_MS
import net.fstab.tachiai.platform.media.HOLD_RECHECK_TOLERANCE_MS
import net.fstab.tachiai.platform.media.LIVE_DELAY_LIMIT_MS
import net.fstab.tachiai.platform.media.LIVE_OLDEST_RESUME_MARGIN_MS
import net.fstab.tachiai.platform.media.LIVE_REWIND_FLOOR_BEYOND_WINDOW_MS
import net.fstab.tachiai.platform.media.LIVE_REWIND_MARGIN_MS
import net.fstab.tachiai.platform.media.LIVE_REWIND_MAX_BYTES
import net.fstab.tachiai.platform.media.LIVE_REWIND_MAX_SPAN_MS
import net.fstab.tachiai.platform.media.LIVE_SKIP_START_MARGIN_MS
import net.fstab.tachiai.platform.media.SKIP_END_MARGIN_MS
import net.fstab.tachiai.platform.media.countdownText
import net.fstab.tachiai.platform.media.eventMarkText
import net.fstab.tachiai.platform.media.oldestResumeText
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

// Android's English for the core's structured timing messages, checked
// against each vector's `text` (conformance/timing) until the shared text
// catalog replaces the platforms' tables.
class TimingTextConformanceTest {
    private class Renderer(val type: KType, val render: (Any?) -> String?)

    private inline fun <reified T : Any> text(nullable: Boolean = false, crossinline render: (T) -> String) =
        Renderer(T::class.createType(nullable = nullable)) { value -> (value as T?)?.let { render(it) } }

    private val renderers = mapOf(
        "playback_clock" to text<PlaybackClock> { playbackClockText(it) },
        "transport_position" to text<TransportPosition> { transportPositionText(it) },
        "behind_live_position" to text<TransportPosition> { transportPositionText(it) },
        "skip_amount" to text<SkipAmount> { skipAmountText(it) },
        "delay_build_countdown" to text<CountdownClock> { countdownText(it) },
        "skip_refusal" to text<SkipRefusal>(nullable = true) { skipRefusalText(it) },
        "live_notice" to text<LiveNotice>(nullable = true) { liveNoticeText(it) },
        "oldest_resume_notice" to text<OldestResumeNotice> { oldestResumeText(it) },
        "replay_resume_notice" to text<ReplayResumeNotice>(nullable = true) { replayResumeText(it) },
        "start_over_notice" to text<StartOverNotice>(nullable = true) { startOverText(it) },
        "event_mark_notice" to text<EventMarkNotice> { eventMarkText(it) },
        // A host's own reason is shown as given; vectors name it {reason}.
        "pair_offset_session_view" to Renderer(PairOffsetSessionView::class.createType()) { value ->
            (value as PairOffsetSessionView).message?.let { message -> pairOffsetMessageText(message) { "{reason}" } }
        },
    )

    @Test fun `every structured timing message renders its pinned English`() {
        val failures = mutableListOf<String>()
        val checked = mutableSetOf<String>()
        for ((file, suite) in ConformanceVectors.suites()) {
            val function = suite.getString("function")
            val renderer = renderers[function] ?: continue
            checked += function
            val cases = suite.getJSONArray("cases")
            for (index in 0 until cases.length()) {
                val case = cases.getJSONObject(index)
                val where = "${file.name}: ${case.getString("name")}"
                if (!case.has("text")) { failures += "$where: no text"; continue }
                val expected = case.get("text").takeUnless { it == JSONObject.NULL } as String?
                val actual = renderer.render(ConformanceVectors.decode(case.opt("expected"), renderer.type))
                if (actual != expected) failures += "$where: expected <$expected>, got <$actual>"
            }
        }
        assertEquals(renderers.keys, checked)
        assertEquals(emptyList<String>(), failures)
    }

    @Test fun `Android's timing constants are the core's`() {
        val core = timingConstants()
        assertEquals(listOf(core.liveRewindFloorBeyondWindowMs, core.liveRewindMarginMs, core.liveDelayLimitMs,
            core.liveRewindMaxSpanMs, core.liveRewindMaxBytes, core.liveOldestResumeMarginMs,
            core.delayBuildHoldMarginMs, core.delayBuildReanchorLimit, core.delayBuildSlackMs, core.delayBuildResumeLimitMs,
            core.holdRecheckToleranceMs, core.skipEndMarginMs, core.liveSkipStartMarginMs, core.skipShortMs, core.skipLongMs,
            core.scrubCommitIdleMs, core.scrubAccelerateAfterMs, core.liveEdgeMs, core.maxPairOffsetMs,
            core.maxReplayPositionRecords, core.maxReplayPositionMs, core.replayPositionSaveIntervalMs,
            core.replayResumeStallMs, core.replayResumeLimitMs, core.replayResumeTargetToleranceMs),
            listOf(LIVE_REWIND_FLOOR_BEYOND_WINDOW_MS, LIVE_REWIND_MARGIN_MS, LIVE_DELAY_LIMIT_MS, LIVE_REWIND_MAX_SPAN_MS,
                LIVE_REWIND_MAX_BYTES, LIVE_OLDEST_RESUME_MARGIN_MS, DELAY_BUILD_HOLD_MARGIN_MS,
                DELAY_BUILD_REANCHOR_LIMIT.toLong(), DELAY_BUILD_SLACK_MS, DELAY_BUILD_RESUME_LIMIT_MS,
                HOLD_RECHECK_TOLERANCE_MS, SKIP_END_MARGIN_MS, LIVE_SKIP_START_MARGIN_MS, ViewerTransportSteps.SHORT_MS,
                ViewerTransportSteps.LONG_MS, ViewerTransportSteps.SCRUB_COMMIT_IDLE_MS,
                ViewerTransportSteps.SCRUB_ACCELERATE_AFTER_MS, ViewerTransportSteps.LIVE_EDGE_MS, MAX_PAIR_OFFSET_MS,
                MAX_REPLAY_POSITION_RECORDS.toLong(), MAX_REPLAY_POSITION_MS, REPLAY_POSITION_SAVE_INTERVAL_MS,
                ReplayResumeLoad.STALL_MS, ReplayResumeLoad.LIMIT_MS, ReplayResumeLoad.TARGET_TOLERANCE_MS))
    }
}
