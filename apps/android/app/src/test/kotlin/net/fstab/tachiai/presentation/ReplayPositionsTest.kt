package net.fstab.tachiai.presentation

import net.fstab.tachiai.platform.media.NativeMixedSide
import net.fstab.tachiai.platform.media.NativePairSkipPlan
import net.fstab.tachiai.platform.media.NativeSeekOutcome
import net.fstab.tachiai.platform.media.NativeTimingSnapshot
import net.fstab.tachiai.platform.media.NativeSkipTarget
import net.fstab.tachiai.platform.media.nativePairSkipPlan
import net.fstab.tachiai.platform.media.nativeReplayStartPlan
import net.fstab.tachiai.provider.catalog.CatalogIntent
import net.fstab.tachiai.provider.catalog.CatalogResource
import org.junit.Assert.*
import org.junit.Test

// Remembered replay positions (#655 part 2): identity, resume decisions,
// pair baseline, notices, Start over and the save schedule.
class ReplayPositionsTest {
    private val first = "12345678-1234-1234-1234-123456789abc"
    private val second = "12345678-1234-1234-1234-123456789abd"
    private fun twitch(resource: String = "12345", replay: Boolean = true, instance: String = first) =
        ConfiguredPlaybackFeed(ConfiguredFeedChoice(first, instance),
            CatalogResource(ProviderId("twitch"), if (replay) "video" else "broadcaster", resource,
                if (replay) CatalogIntent.VIDEO else CatalogIntent.CHANNEL),
            PrototypeService.TWITCH, if (replay) PrototypePlaybackKind.REPLAY else PrototypePlaybackKind.LIVE)
    private fun abemaSlot(identity: String = "sumo/CQ2AnExAX8s7LT") = ConfiguredPlaybackFeed(ConfiguredFeedChoice(second, second),
        CatalogResource(ProviderId("abema"), "slot", identity, CatalogIntent.BROADCAST),
        PrototypeService.ABEMA, PrototypePlaybackKind.REPLAY)
    private fun snapshot(position: Long? = 60_000, live: Boolean = false, ad: Boolean = false, state: Int = 3,
        playing: Boolean = true) = NativeTimingSnapshot(position, 600_000, null, null, null, null, live, live,
        true, true, ad, playing, playing, state, 1f)

    @Test fun keyHashesOnlyTheItemIdentity() {
        val key = replayPositionKey(twitch().resource)
        assertTrue(validReplayPositionKey(key))
        assertEquals(key, replayPositionKey(twitch().resource))
        // Another provider instance or account shares the item's position.
        assertEquals(key, replayPositionKey(twitch(instance = second).resource))
        assertNotEquals(key, replayPositionKey(twitch("12346").resource))
        assertNotEquals(replayPositionKey(abemaSlot().resource), replayPositionKey(abemaSlot("sumo/CQ2AnExAX8s7LU").resource))
        assertFalse(key.contains("12345")); assertFalse(key.contains("twitch"))
    }

    @Test fun replayFeedsRememberPositionsAndLiveFeedsNever() {
        val single = replayPositionKeys(ConfiguredPlaybackSelection(twitch(), null))
        assertEquals(listOf(replayPositionKey(twitch().resource), null), single)
        val pair = replayPositionKeys(ConfiguredPlaybackSelection(abemaSlot(), twitch()))
        assertEquals(listOf(replayPositionKey(abemaSlot().resource), replayPositionKey(twitch().resource)), pair)
        assertEquals(listOf(null, null), replayPositionKeys(ConfiguredPlaybackSelection(null, twitch(replay = false))))
        assertEquals(listOf(null, null),
            replayPositionKeys(ConfiguredPlaybackSelection(twitch("12345", replay = false), twitch("12346", replay = false))))
        // A replay paired with a live feed remembers its own position, in either
        // slot (user, 2026-12-02); the live feed is never remembered.
        assertEquals(listOf(replayPositionKey(abemaSlot().resource), null),
            replayPositionKeys(ConfiguredPlaybackSelection(abemaSlot(), twitch(replay = false))))
        assertEquals(listOf(null, replayPositionKey(abemaSlot().resource)),
            replayPositionKeys(ConfiguredPlaybackSelection(twitch(replay = false), abemaSlot())))
    }

    @Test fun replayPairedWithLiveKeepsItsResumeOverTheSavedOffset() {
        val replays = ConfiguredPlaybackSelection(abemaSlot(), twitch())
        val mixed = ConfiguredPlaybackSelection(abemaSlot(), twitch(replay = false))
        val mixedB = ConfiguredPlaybackSelection(twitch(replay = false), abemaSlot())
        // Without a resume every pair restores its saved offset at startup.
        assertTrue(pairOffsetRestoresAfterResume(false, replays))
        assertTrue(pairOffsetRestoresAfterResume(false, mixed))
        // A resumed pair of replays restores the remaining difference.
        assertTrue(pairOffsetRestoresAfterResume(true, replays))
        // A resumed replay paired with a live feed keeps its position.
        assertFalse(pairOffsetRestoresAfterResume(true, mixed))
        assertFalse(pairOffsetRestoresAfterResume(true, mixedB))
        assertTrue(pairOffsetRestoresAfterResume(true, null))
    }

    @Test fun resumedReplayAndLivePairKeepsTheReplayAndRetainsTheSavedOffset() {
        val token = Any(); val saved = PairOffsetPreference(45_000, true)
        val session = PairOffsetSession(saved)
        // The replay resumed at 2:14:05; the live feed is at its live position.
        val baseline = pairOffsetResumeBaselineMs(true, snapshot(8_045_000), snapshot(5_000, live = true))
        assertEquals(8_045_000L, baseline)
        session.bind(token, baseline)
        assertFalse(pairOffsetRestoresAfterResume(true, ConfiguredPlaybackSelection(abemaSlot(), twitch(replay = false))))
        session.skipStartup()
        // No startup restore moves the replay away from its resumed position.
        assertNull(session.planStartup(token, 0))
        assertNull(session.planStartup(token, 0, timelineCorrectionMs = 1_000))
        assertEquals(8_045_000L, session.state.appliedOffsetMs)
        assertFalse(session.state.enabledApplied)
        assertEquals(saved, session.state.preference)
        assertTrue(session.state.saved)
        assertNull(session.pendingSave)
        // Apply offset still applies the saved offset from the resumed baseline.
        val apply = checkNotNull(session.planToggle(token, true, 0))
        assertEquals(45_000L - 8_045_000L, apply.deltaMs)
        assertEquals(45_000L, apply.targetOffsetMs)
    }

    @Test fun resumedReplayAndLivePairSuppressesTheOffsetOnRetryUntilTimingSettlesIt() {
        val policy = ViewerRetryIntentPolicy()
        policy.replayResumeKept()
        val retry = policy.plan(savedOffsetEnabled = true, automaticRestoreOffset = null, incidentRestoreWanted = null,
            desiredPlaying = true, siblingRequested = true, explicitPlaybackHeld = false)
        assertFalse(retry.restoreOffset)
        assertTrue(retry.skipOffsetStartup)
        assertTrue(retry.resumePlayback)
        val automatic = policy.plan(true, automaticRestoreOffset = true, incidentRestoreWanted = true,
            desiredPlaying = true, siblingRequested = true, explicitPlaybackHeld = false)
        assertFalse(automatic.restoreOffset)
        assertTrue(automatic.skipOffsetStartup)
        // Apply offset or a Timing change that settles restores it on retry again.
        policy.settledOffsetPreference(true)
        val after = policy.plan(true, null, null, desiredPlaying = true, siblingRequested = true, explicitPlaybackHeld = false)
        assertTrue(after.restoreOffset)
        assertFalse(after.skipOffsetStartup)
    }

    @Test fun retryUsesThisSessionsPositionOtherwiseTheSavedOne() {
        assertEquals(8_000L, replayResumeTargetMs(retrying = false, retryPositionMs = null, savedPositionMs = 8_000))
        assertEquals(9_000L, replayResumeTargetMs(retrying = true, retryPositionMs = 9_000, savedPositionMs = 8_000))
        // A retry before the first preparation still resumes the saved position.
        assertEquals(8_000L, replayResumeTargetMs(retrying = true, retryPositionMs = null, savedPositionMs = 8_000))
        // Play again forgets both, so it starts from the beginning.
        assertNull(replayResumeTargetMs(retrying = true, retryPositionMs = null, savedPositionMs = null))
        assertNull(replayResumeTargetMs(retrying = false, retryPositionMs = 9_000, savedPositionMs = null))
    }

    @Test fun positionsInsideAdsLiveOrUnreadyFeedsAreNotRemembered() {
        assertEquals(60_000L, rememberedReplayPositionMs(snapshot()))
        assertEquals(60_000L, rememberedReplayPositionMs(snapshot(playing = false)))
        assertNull(rememberedReplayPositionMs(snapshot(ad = true)))
        assertNull(rememberedReplayPositionMs(snapshot(live = true)))
        assertNull(rememberedReplayPositionMs(snapshot(state = 2)))
        assertNull(rememberedReplayPositionMs(snapshot(position = -1)))
        assertNull(rememberedReplayPositionMs(snapshot(position = null)))
        assertNull(rememberedReplayPositionMs(null))
    }

    @Test fun resumedPairStartsFromItsDisplacement() {
        assertEquals(0L, pairOffsetResumeBaselineMs(false, snapshot(130_000), snapshot(70_000)))
        assertEquals(60_000L, pairOffsetResumeBaselineMs(true, snapshot(130_000), snapshot(70_000)))
        assertEquals(-60_000L, pairOffsetResumeBaselineMs(true, snapshot(70_000), snapshot(130_000)))
        // A live feed sits at its default position.
        assertEquals(130_000L, pairOffsetResumeBaselineMs(true, snapshot(130_000), snapshot(5_000, live = true)))
        assertNull(pairOffsetResumeBaselineMs(true, snapshot(MAX_PAIR_OFFSET_MS + 1), snapshot(0)))
    }

    @Test fun resumeNoticeNamesWhereEachFeedResumed() {
        assertNull(replayResumeNotice(emptyMap(), false))
        assertEquals("Resumed at 2:14:05. Start over is in ⋯ More.",
            replayResumeNotice(mapOf(NativeMixedSide.A to ReplayResumed(8_045_000, 17_100_000)), false))
        assertEquals("Resumed at 4:05. Start over is in ⋯ More.",
            replayResumeNotice(mapOf(NativeMixedSide.B to ReplayResumed(245_000, 600_000)), false))
        assertEquals("Resumed A at 2:14:05, B at 2:14:17. Start over is in ⋯ More.",
            replayResumeNotice(mapOf(NativeMixedSide.B to ReplayResumed(8_057_000, 17_100_000),
                NativeMixedSide.A to ReplayResumed(8_045_000, 17_100_000)), true))
        // The replay of a replay-and-live pair is named alone.
        assertEquals("Resumed A at 2:14:05. Start over is in ⋯ More.",
            replayResumeNotice(mapOf(NativeMixedSide.A to ReplayResumed(8_045_000, 17_100_000)), true))
    }

    @Test fun startOverMovesBackToTheEarliestStartKeepingThePairOffset() {
        val pair = nativePairSkipPlan(mapOf(NativeMixedSide.A to snapshot(130_000), NativeMixedSide.B to snapshot(70_000)),
            START_OVER_MS)
        assertEquals(NativeSeekOutcome.CLAMPED, pair.outcome)
        assertEquals(-70_000L, pair.movementMs)
        assertEquals(listOf(60_000L, 0L), pair.targets.map { it.targetMs })
        assertEquals("Started over · 1:00 / 10:00", startOverNotice(pair, 60_000, 600_000, pair = true))
        val single = nativePairSkipPlan(mapOf(NativeMixedSide.A to snapshot(245_000)), START_OVER_MS)
        assertEquals(listOf(0L), single.targets.map { it.targetMs })
        assertEquals("Started over · 0:00 / 10:00", startOverNotice(single, 0, 600_000, pair = false))
        val atStart = nativePairSkipPlan(mapOf(NativeMixedSide.A to snapshot(0)), START_OVER_MS)
        assertEquals(NativeSeekOutcome.NO_CHANGE, atStart.outcome)
        assertEquals("At the start.", startOverNotice(atStart, null, 600_000, pair = false))
        val ad = nativePairSkipPlan(mapOf(NativeMixedSide.A to snapshot(130_000), NativeMixedSide.B to snapshot(70_000, ad = true)),
            START_OVER_MS)
        assertEquals("Skipping waits for B's advertisement; neither feed moved.", startOverNotice(ad, null, 600_000, pair = true))
        assertEquals("Skipping is unavailable right now.",
            startOverNotice(NativePairSkipPlan(NativeSeekOutcome.UNAVAILABLE), null, 600_000, pair = false))
    }

    // In a replay-and-live view Start over moves only the replay back to 0:00
    // (user, 2026-12-02); replay views keep the shared move.
    @Test fun startOverWithALiveFeedMovesOnlyTheReplay() {
        assertTrue(startOverMovesOnlyReplays(ConfiguredPlaybackSelection(abemaSlot(), twitch(replay = false))))
        assertTrue(startOverMovesOnlyReplays(ConfiguredPlaybackSelection(twitch(replay = false), abemaSlot())))
        assertFalse(startOverMovesOnlyReplays(ConfiguredPlaybackSelection(abemaSlot(), twitch())))
        assertFalse(startOverMovesOnlyReplays(ConfiguredPlaybackSelection(twitch(), null)))
        assertFalse(startOverMovesOnlyReplays(ConfiguredPlaybackSelection(null, twitch(replay = false))))
        assertFalse(startOverMovesOnlyReplays(
            ConfiguredPlaybackSelection(twitch("12345", replay = false), twitch("12346", replay = false))))
        assertFalse(startOverMovesOnlyReplays(null))
        val plan = nativeReplayStartPlan(mapOf(NativeMixedSide.A to snapshot(245_000),
            NativeMixedSide.B to snapshot(5_000, live = true)))
        assertEquals(listOf(NativeSkipTarget(NativeMixedSide.A, 245_000, 0)), plan.targets)
        assertEquals("Started over · 0:00 / 10:00", startOverNotice(plan, 0, 600_000, pair = true))
        val atStart = nativeReplayStartPlan(mapOf(NativeMixedSide.A to snapshot(5_000, live = true),
            NativeMixedSide.B to snapshot(0)))
        assertEquals("B is at its start; neither feed moved.", startOverNotice(atStart, null, 600_000, pair = true))
    }

    // Start over moved the replay alone, so, as after Back to live, the
    // applied offset becomes unknown and nothing restores the saved offset in
    // this session; the saved offset itself is unchanged and not rewritten.
    @Test fun startOverWithALiveFeedKeepsTheSavedOffsetUnchangedAndUnapplied() {
        val token = Any(); val saved = PairOffsetPreference(45_000, true)
        val session = PairOffsetSession(saved)
        session.bind(token)
        val startup = checkNotNull(session.planStartup(token, 0))
        session.dispatched(startup, NativeSeekOutcome.REQUESTED)
        session.observe(token, 1, 45_000, busy = false)
        assertTrue(session.state.enabledApplied)
        val policy = ViewerRetryIntentPolicy()
        session.skipStartup()
        policy.replayStartedOver()
        session.invalidate(token)
        assertNull(session.state.appliedOffsetMs)
        assertFalse(session.state.enabledApplied)
        assertEquals(saved, session.state.preference)
        assertTrue(session.state.saved)
        assertNull(session.pendingSave)
        assertNull(session.planStartup(token, 1))
        assertNull(session.planRestart(token, 1, null))
        assertNull(session.planRecovery(token, 1, -245_000))
        val retry = policy.plan(savedOffsetEnabled = true, automaticRestoreOffset = true, incidentRestoreWanted = true,
            desiredPlaying = true, siblingRequested = true, explicitPlaybackHeld = false)
        assertFalse(retry.restoreOffset)
        assertTrue(retry.skipOffsetStartup)
        assertTrue(retry.resumePlayback)
    }

    @Test fun saverWritesChangedPositionsEveryIntervalAndAtOnceWhenForced() {
        val a = "a".repeat(64); val b = "b".repeat(64)
        val saver = ReplayPositionSaver(startMs = 1_000)
        saver.seed(mapOf(a to 8_000L))
        // The resumed position is already stored.
        assertEquals(emptyMap<String, Long>(), saver.due(20_000, mapOf(a to 8_000L), force = true))
        assertEquals(emptyMap<String, Long>(), saver.due(5_000, mapOf(a to 12_000L), force = false))
        assertEquals(mapOf(a to 12_000L), saver.due(11_000, mapOf(a to 12_000L), force = false))
        assertEquals(emptyMap<String, Long>(), saver.due(15_000, mapOf(a to 16_000L, b to 1_000L), force = false))
        // Pause, leaving and the background write at once.
        assertEquals(mapOf(a to 16_000L, b to 1_000L), saver.due(15_500, mapOf(a to 16_000L, b to 1_000L), force = true))
        // A paused feed's unchanged position is not written again.
        assertEquals(emptyMap<String, Long>(), saver.due(60_000, mapOf(a to 16_000L, b to 1_000L), force = false))
    }

    @Test fun startOverAndPlayAgainForgetSoTheNextPositionIsWritten() {
        val a = "a".repeat(64)
        val saver = ReplayPositionSaver(startMs = 0)
        assertEquals(mapOf(a to 30_000L), saver.due(10_000, mapOf(a to 30_000L), force = false))
        saver.forget(setOf(a))
        assertEquals(mapOf(a to 30_000L), saver.due(10_100, mapOf(a to 30_000L), force = true))
    }

    @Test fun replayAndLivePairSavesAndForgetsOnlyTheReplay() {
        val keys = replayPositionKeys(ConfiguredPlaybackSelection(twitch(replay = false), abemaSlot()))
        val replay = checkNotNull(keys[1])
        assertNull(keys[0])
        val saver = ReplayPositionSaver(startMs = 0)
        saver.seed(mapOf(replay to 8_045_000L))
        // Only keyed slots contribute a position, as the viewer collects them.
        val current = keys.mapIndexedNotNull { index, key -> key?.let { it to 8_045_000L + index } }.toMap()
        assertEquals(mapOf(replay to 8_045_001L), saver.due(10_000, current, force = false))
        // Start over and Play again forget the selected slots' keys: only the replay's.
        val forgotten = listOf(0, 1).mapNotNull { keys.getOrNull(it) }.toSet()
        assertEquals(setOf(replay), forgotten)
        saver.forget(forgotten)
        assertEquals(mapOf(replay to 8_045_001L), saver.due(10_100, current, force = true))
    }
}
