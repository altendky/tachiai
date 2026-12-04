package net.fstab.tachiai.presentation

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
import org.junit.Assert.assertEquals
import org.junit.Test

// Android's timing constants, checked equal to the shared core's.
class TimingConstantsTest {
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
