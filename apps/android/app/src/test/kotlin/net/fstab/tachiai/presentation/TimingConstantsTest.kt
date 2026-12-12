package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.timingConstants
import net.fstab.tachiai.platform.media.DELAY_BUILD_RESUME_LIMIT_MS
import net.fstab.tachiai.platform.media.DELAY_BUILD_SLACK_MS
import net.fstab.tachiai.platform.media.MAX_NATIVE_TIMELINE_SAMPLES
import org.junit.Assert.assertEquals
import org.junit.Test

// Android's timing constants, read from the shared core (#1377).
class TimingConstantsTest {
    @Test fun `Android's timing constants are the core's`() {
        val core = timingConstants()
        assertEquals(listOf(core.delayBuildSlackMs, core.delayBuildResumeLimitMs, core.skipShortMs, core.skipLongMs,
            core.scrubCommitIdleMs, core.scrubAccelerateAfterMs, core.liveEdgeMs, core.maxPairOffsetMs,
            core.maxReplayPositionRecords, core.maxReplayPositionMs, core.replayPositionSaveIntervalMs,
            core.maxTimelineSamples),
            listOf(DELAY_BUILD_SLACK_MS, DELAY_BUILD_RESUME_LIMIT_MS, ViewerTransportSteps.SHORT_MS,
                ViewerTransportSteps.LONG_MS, ViewerTransportSteps.SCRUB_COMMIT_IDLE_MS,
                ViewerTransportSteps.SCRUB_ACCELERATE_AFTER_MS, ViewerTransportSteps.LIVE_EDGE_MS, MAX_PAIR_OFFSET_MS,
                MAX_REPLAY_POSITION_RECORDS.toLong(), MAX_REPLAY_POSITION_MS, REPLAY_POSITION_SAVE_INTERVAL_MS,
                MAX_NATIVE_TIMELINE_SAMPLES.toLong()))
    }
}
